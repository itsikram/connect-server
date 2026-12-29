// What the feed knows about the person looking at it.
//
// "Taste" changes slowly and is kept for a few minutes: the topics they like
// (learned from what they react to, comment on, share and post, from the
// videos they watch to the end or leave at once, from the topics they picked,
// and from their own profile), and the people they are close to (reactions,
// comments, chats, family ties). Posts and videos teach the same taste: liking
// cricket videos brings cricket posts up too.
//
// "Signals" belong to one set of posts on offer: which of them the person has
// seen, which their connects reacted to, which authors they share connects,
// a workplace, a school or an area with.
const { prisma, jsonArray } = require('../../utils/db');
const cache = require('../../utils/cache');
const { classify } = require('./topics');
const { factsByIds } = require('./postFacts');
const { watchFactsByIds } = require('./watchFacts');
const { recentViews, verdictOf } = require('./watchViews');

const DAY_MS = 86400000;
const TASTE_TTL_MS = 5 * 60 * 1000;

const HISTORY = { reacts: 300, comments: 200, shares: 100, ownPosts: 50 };
/** An action counts half as much after this many days. */
const HALF_LIFE_DAYS = 45;
const MESSAGE_DAYS = 90;

// How much each action says about topics and about the author.
const REACT_WEIGHT = { love: 1.5, wow: 1.2, haha: 1.2, like: 1, sad: 0.8, angry: 0.3 };
// "watched": a video played most of the way. "skipped": one left in its
// first seconds, a weak sign on its own that adds up over several.
const TOPIC_WEIGHT = { comment: 2, share: 3, own: 1.5, liked: 4, hidden: -3, watched: 0.8, skipped: -0.25 };
const AUTHOR_WEIGHT = { react: 1, comment: 2, share: 3, liked: 4, hidden: -1.5, watched: 0.6, skipped: -0.1 };

/** Weight of all liked actions at which learned topics count in full. */
const CONFIDENT_AT = 6;
const LEARNED_MAX = 0.9;
/** One hidden post lowers its topics by half; two take them to the floor. */
const DISLIKE_SCALE = 6;
const PICKED_WEIGHT = 0.85;
const PROFILE_WEIGHT = 0.3;
const MAX_HASHTAGS = 50;

const MESSAGE_POINTS_MAX = 3;
const RECIPROCITY_POINTS = 0.3;
const RECIPROCITY_MAX = 1.5;

// Family, partners and best friends, as written in the "relation" of a connect.
const CLOSE_RELATION = new RegExp(
    '^(?:my\\s+)?(?:mom|mum|mother|dad|father|parent|sibling|brother|sister|spouse|wife|husband|partner|fianc|son|daughter|child|family|best\\s*friend|bestie|uncle|aunt|cousin|grand|girlfriend|boyfriend)',
    'i',
);
const CLOSE_RELATION_BN = /^(?:মা|বাবা|আব্বু|আম্মু|ভাই|বোন|স্ত্রী|স্বামী|ছেলে|মেয়ে|সন্তান|পরিবার)/;
const isCloseRelation = (type) => {
    const text = String(type || '').trim().normalize('NFC');
    return CLOSE_RELATION.test(text) || CLOSE_RELATION_BN.test(text);
};

const decay = (at, now) => 0.5 ** (Math.max(0, now - at) / DAY_MS / HALF_LIFE_DAYS);

const cleanName = (value) =>
    String(value || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

// Words that say nothing about where someone lives.
const AREA_NOISE = new Set([
    'road', 'house', 'flat', 'block', 'sector', 'lane', 'street', 'village', 'post', 'office', 'thana', 'upazila',
    'district', 'division', 'sadar', 'city', 'town', 'area', 'near', 'bangladesh', 'north', 'south', 'east', 'west',
    'গ্রাম', 'থানা', 'জেলা', 'উপজেলা', 'বাংলাদেশ', 'রোড', 'সদর', 'বাড়ি',
]);
const areaWords = (...addresses) => {
    const words = new Set();
    for (const address of addresses) {
        for (const word of cleanName(address).split(' ')) {
            if (word.length >= 4 && !AREA_NOISE.has(word) && !/^\d+$/.test(word)) words.add(word);
        }
    }
    return words;
};

const names = (list, field = 'name') =>
    new Set(jsonArray(list).map((item) => cleanName(item?.[field])).filter((name) => name.length >= 3));

/** Workplaces, schools and area of a profile row, ready to compare. */
const placesOf = (profile) => ({
    work: names(profile?.workPlaces),
    school: names(profile?.schools),
    area: areaWords(profile?.presentAddress, profile?.permanentAddress),
});

const shares = (a, b) => {
    for (const value of a) if (b.has(value)) return true;
    return false;
};

/** What two people have in common, or null. */
const matchPlaces = (mine, theirs) => {
    const match = {
        work: shares(mine.work, theirs.work),
        school: shares(mine.school, theirs.school),
        area: shares(mine.area, theirs.area),
    };
    return match.work || match.school || match.area ? match : null;
};

const profileText = (profile) =>
    [
        profile?.bio && profile.bio !== 'Hello World, I am a new User' ? profile.bio : '',
        ...jsonArray(profile?.workPlaces).map((item) => item?.designation),
        ...jsonArray(profile?.schools).map((item) => item?.degree),
    ]
        .filter((part) => typeof part === 'string' && part.trim())
        .join('\n');

/**
 * Taste from a person's history. Pure: every row is passed in.
 *
 * events:        [{ postId, kind: react|comment|share|own|liked|hidden|watched|skipped, type?, at }]
 * posts:         Map(post id -> { author, topics, hashtags }); a video is
 *                under "w:" + its id (WATCH_KEY)
 * messageCounts: Map(profile id -> messages exchanged lately)
 * reciprocity:   Map(profile id -> their reactions and comments on my posts)
 */
const buildTaste = ({
    profileId,
    events = [],
    posts = new Map(),
    following = [],
    relationships = [],
    messageCounts = new Map(),
    reciprocity = new Map(),
    prefs,
    profile,
    now = Date.now(),
}) => {
    const me = String(profileId);
    const raw = new Map();
    const tags = new Map();
    const authorPoints = new Map();
    let liking = 0;

    const addPoints = (author, points) => {
        if (!author || author === me || !points) return;
        authorPoints.set(author, (authorPoints.get(author) || 0) + points);
    };

    for (const event of events) {
        const post = posts.get(String(event.postId));
        if (!post) continue;
        const fade = decay(event.at, now);
        const topicWeight = event.kind === 'react' ? REACT_WEIGHT[event.type] ?? 1 : TOPIC_WEIGHT[event.kind] || 0;
        if (post.topics.length && topicWeight) {
            const each = (topicWeight * fade) / Math.sqrt(post.topics.length);
            for (const topic of post.topics) raw.set(topic, (raw.get(topic) || 0) + each);
        }
        if (topicWeight > 0) {
            liking += topicWeight * fade;
            for (const tag of post.hashtags) tags.set(tag, (tags.get(tag) || 0) + topicWeight * fade);
        }
        if (event.kind !== 'own') addPoints(post.author ? String(post.author) : '', (AUTHOR_WEIGHT[event.kind] || 0) * fade);
    }

    for (const [other, count] of messageCounts) {
        addPoints(String(other), Math.min(MESSAGE_POINTS_MAX, Math.log2(1 + count) / 2));
    }
    for (const [other, count] of reciprocity) {
        addPoints(String(other), Math.min(RECIPROCITY_MAX, RECIPROCITY_POINTS * count));
    }

    // Learned topics: the most liked one sets the scale, and a short history
    // counts for less than a long one.
    const interests = new Map();
    const strongest = Math.max(0, ...raw.values());
    const confidence = LEARNED_MAX * Math.min(1, liking / CONFIDENT_AT);
    for (const [topic, value] of raw) {
        if (value > 0 && strongest > 0) interests.set(topic, (value / strongest) * confidence);
        else if (value < 0) interests.set(topic, Math.max(-1, value / DISLIKE_SCALE));
    }
    const learned = [...interests.entries()]
        .filter(([, weight]) => weight >= 0.15)
        .sort((a, b) => b[1] - a[1])
        .map(([key]) => key);

    // Topics read from the profile itself: bio, job titles, degrees.
    const fromProfile = classify({ text: profileText(profile) });
    for (const topic of fromProfile) {
        if ((interests.get(topic) || 0) >= 0) interests.set(topic, Math.max(interests.get(topic) || 0, PROFILE_WEIGHT));
    }
    // Topics the person picked themselves beat everything learned.
    const picked = new Set(prefs?.topics || []);
    for (const topic of picked) interests.set(topic, Math.max(interests.get(topic) || 0, PICKED_WEIGHT));

    const hashtags = new Set(
        [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_HASHTAGS).map(([tag]) => tag),
    );

    const close = new Set();
    for (const row of relationships) {
        if (!isCloseRelation(row.relationType)) continue;
        const other = String(row.userA) === me ? String(row.userB) : String(row.userA);
        if (other !== me) close.add(other);
    }

    return {
        profileId: me,
        interests,
        hashtags,
        authorPoints,
        close,
        following: new Set(following.map(String)),
        picked,
        learned,
        places: placesOf(profile),
        hasHistory: liking > 0,
    };
};

/** A video's key among a person's events, next to post ids. */
const WATCH_KEY = (id) => `w:${id}`;

const countBy = (rows, field) => {
    const counts = new Map();
    for (const row of rows) {
        const key = row[field];
        if (key) counts.set(String(key), (counts.get(String(key)) || 0) + (row._count?._all ?? 1));
    }
    return counts;
};

const readTaste = async (profile, prefs) => {
    const me = String(profile._id || profile.id);
    const since = new Date(Date.now() - MESSAGE_DAYS * DAY_MS);
    const newest = { createdAt: 'desc' };
    const [reacts, comments, shared, ownPosts, follows, relationships, sent, received, watchReacts, watchComments, watchShared, ownWatches, views] = await Promise.all([
        prisma.postReact.findMany({ where: { profile: me }, orderBy: newest, take: HISTORY.reacts, select: { post: true, type: true, createdAt: true } }),
        prisma.comment.findMany({ where: { author: me, post: { not: null } }, orderBy: newest, take: HISTORY.comments, select: { post: true, createdAt: true } }),
        prisma.postShare.findMany({ where: { profile: me }, orderBy: newest, take: HISTORY.shares, select: { post: true, createdAt: true } }),
        prisma.post.findMany({ where: { author: me }, orderBy: newest, take: HISTORY.ownPosts, select: { id: true, createdAt: true } }),
        prisma.follow.findMany({ where: { follower: me }, take: 2000, select: { following: true } }),
        prisma.relationship.findMany({ where: { OR: [{ userA: me }, { userB: me }] }, select: { userA: true, userB: true, relationType: true } }),
        prisma.message.groupBy({ by: ['receiverId'], where: { senderId: me, timestamp: { gte: since } }, _count: { _all: true } }),
        prisma.message.groupBy({ by: ['senderId'], where: { receiverId: me, timestamp: { gte: since } }, _count: { _all: true } }),
        prisma.watchReact.findMany({ where: { profile: me }, orderBy: newest, take: HISTORY.reacts, select: { watch: true, type: true, createdAt: true } }),
        prisma.comment.findMany({ where: { author: me, watch: { not: null } }, orderBy: newest, take: HISTORY.comments, select: { watch: true, createdAt: true } }),
        prisma.watchShare.findMany({ where: { profile: me }, orderBy: newest, take: HISTORY.shares, select: { watch: true, createdAt: true } }),
        prisma.watch.findMany({ where: { author: me }, orderBy: newest, take: HISTORY.ownPosts, select: { id: true, createdAt: true } }),
        // Watch time is an extra: without its table the feed still ranks.
        recentViews(me).catch(() => []),
    ]);

    const at = (row) => new Date(row.createdAt).getTime();
    const events = [
        ...reacts.map((row) => ({ postId: row.post, kind: 'react', type: row.type, at: at(row) })),
        ...comments.map((row) => ({ postId: row.post, kind: 'comment', at: at(row) })),
        ...shared.map((row) => ({ postId: row.post, kind: 'share', at: at(row) })),
        ...ownPosts.map((row) => ({ postId: row.id, kind: 'own', at: at(row) })),
        ...[...prefs.liked].map(([postId, when]) => ({ postId, kind: 'liked', at: when })),
        ...[...prefs.hidden].map(([postId, when]) => ({ postId, kind: 'hidden', at: when })),
    ];
    // The same from videos. A video they reacted to, commented on or shared
    // already counted: its watch time is not added on top.
    const acted = new Set([...watchReacts, ...watchComments, ...watchShared].map((row) => row.watch));
    const watchEvents = [
        ...watchReacts.map((row) => ({ watchId: row.watch, kind: 'react', type: row.type, at: at(row) })),
        ...watchComments.map((row) => ({ watchId: row.watch, kind: 'comment', at: at(row) })),
        ...watchShared.map((row) => ({ watchId: row.watch, kind: 'share', at: at(row) })),
        ...ownWatches.map((row) => ({ watchId: row.id, kind: 'own', at: at(row) })),
        ...[...(prefs.watchLiked || [])].map(([watchId, when]) => ({ watchId, kind: 'liked', at: when })),
        ...[...(prefs.watchHidden || [])].map(([watchId, when]) => ({ watchId, kind: 'hidden', at: when })),
        ...views
            .filter((row) => !acted.has(row.watch))
            .map((row) => ({ watchId: row.watch, kind: verdictOf(row), at: new Date(row.updatedAt).getTime() }))
            .filter((event) => event.kind),
    ];

    const ownIds = ownPosts.map((row) => row.id);
    const ownWatchIds = ownWatches.map((row) => row.id);
    const few = { take: 500 };
    const [facts, watchFacts, theirReacts, theirComments, theirWatchReacts, theirWatchComments] = await Promise.all([
        factsByIds(events.map((event) => event.postId)),
        watchFactsByIds(watchEvents.map((event) => event.watchId)),
        ownIds.length ? prisma.postReact.findMany({ where: { post: { in: ownIds } }, ...few, select: { profile: true } }) : [],
        ownIds.length ? prisma.comment.findMany({ where: { post: { in: ownIds } }, ...few, select: { author: true } }) : [],
        ownWatchIds.length ? prisma.watchReact.findMany({ where: { watch: { in: ownWatchIds } }, ...few, select: { profile: true } }) : [],
        ownWatchIds.length ? prisma.comment.findMany({ where: { watch: { in: ownWatchIds } }, ...few, select: { author: true } }) : [],
    ]);

    // id -> { author, topics, hashtags } of every post and video in their history.
    const posts = facts;
    for (const [id, fact] of watchFacts) posts.set(WATCH_KEY(id), fact);
    for (const event of watchEvents) events.push({ ...event, postId: WATCH_KEY(event.watchId) });
    theirReacts.push(...theirWatchReacts);
    theirComments.push(...theirWatchComments);
    const messageCounts = countBy(sent, 'receiverId');
    for (const [other, count] of countBy(received, 'senderId')) messageCounts.set(other, (messageCounts.get(other) || 0) + count);
    const reciprocity = countBy(theirReacts, 'profile');
    for (const [other, count] of countBy(theirComments, 'author')) reciprocity.set(other, (reciprocity.get(other) || 0) + count);
    reciprocity.delete(me);

    return buildTaste({
        profileId: me,
        events,
        posts,
        following: follows.map((row) => row.following),
        relationships,
        messageCounts,
        reciprocity,
        prefs,
        profile,
    });
};

const tasteKey = (profileId) => `feedtaste:${profileId}`;

/** A person's taste, kept for five minutes (forgetTaste drops it sooner). */
const loadTaste = (profile, prefs) =>
    cache.wrap(tasteKey(String(profile._id || profile.id)), TASTE_TTL_MS, [], () => readTaste(profile, prefs));

const forgetTaste = (profileId) => cache.remove(tasteKey(String(profileId)));

/**
 * Reports push a post down for everyone when this many different people sent
 * one, counting only accounts that existed for a month by then. A handful of
 * accounts made for it, or a group of friends, cannot bury somebody's post.
 */
const REPORTS_TO_DEMOTE = 8;
const REPORTER_AGE_MS = 30 * DAY_MS;

/** The posts that enough people reported. `reporters`: Map(post -> Map(person -> when)). */
const demotedBy = async (reporters) => {
    const many = [...reporters].filter(([, who]) => who.size >= REPORTS_TO_DEMOTE);
    if (!many.length) return new Set();
    const people = [...new Set(many.flatMap(([, who]) => [...who.keys()]))];
    const joined = new Map(
        (await prisma.profile.findMany({ where: { id: { in: people } }, select: { id: true, createdAt: true } }))
            .map((row) => [String(row.id), new Date(row.createdAt).getTime()]),
    );
    const isOld = ([person, when]) => when - joined.get(person) >= REPORTER_AGE_MS;
    return new Set(many.filter(([, who]) => [...who].filter(isOld).length >= REPORTS_TO_DEMOTE).map(([post]) => post));
};

/**
 * Signals for the posts on offer. Returns the Maps and Sets ranker.scorePost
 * reads next to the taste: seen, engaged, social, resurfaced, reported,
 * mutuals, profileMatch, plus `mine`: posts this person reported themselves.
 */
const loadSignals = async ({ profileId, posts, connects = [], taste }) => {
    const me = String(profileId);
    const ids = posts.map((post) => post.id);
    const empty = {
        seen: new Set(), engaged: new Set(), social: new Map(), resurfaced: new Set(),
        reported: new Set(), mutuals: new Map(), profileMatch: new Map(), mine: new Set(),
    };
    if (!ids.length) return empty;

    const circle = connects.map(String).filter((id) => id !== me);
    const inCircle = new Set(circle);
    const strangers = [...new Set(posts.map((post) => post.authorId).filter((id) => id && id !== me && !inCircle.has(id)))];
    const authors = [...new Set(posts.map((post) => post.authorId).filter((id) => id && id !== me))];
    const hasPlaces = taste.places.work.size || taste.places.school.size || taste.places.area.size;

    // Reactions and comments by the person and by their connects, read together.
    const us = [me, ...circle];
    const [views, reacts, comments, reports, mutualRows, authorRows] = await Promise.all([
        prisma.postViewer.findMany({ where: { profile: me, post: { in: ids } }, select: { post: true, createdAt: true } }),
        prisma.postReact.findMany({ where: { post: { in: ids }, profile: { in: us } }, select: { post: true, profile: true } }),
        prisma.comment.findMany({ where: { post: { in: ids }, author: { in: us } }, select: { post: true, author: true, createdAt: true } }),
        prisma.report.findMany({ where: { type: 'post', status: 'open', targetPost: { in: ids } }, select: { targetPost: true, reportedBy: true, createdAt: true } }),
        circle.length && strangers.length
            ? prisma.profileConnect.groupBy({ by: ['profile'], where: { profile: { in: strangers }, connect: { in: circle } }, _count: { _all: true } })
            : [],
        hasPlaces && authors.length
            ? prisma.profile.findMany({ where: { id: { in: authors } }, select: { id: true, workPlaces: true, schools: true, presentAddress: true, permanentAddress: true } })
            : [],
    ]);

    const myReacts = reacts.filter((row) => String(row.profile) === me);
    const theirReacts = reacts.filter((row) => String(row.profile) !== me);
    const myComments = comments.filter((row) => String(row.author) === me);
    const theirComments = comments.filter((row) => String(row.author) !== me);

    const seenAt = new Map(views.map((row) => [row.post, new Date(row.createdAt).getTime()]));
    const engaged = new Set([...myReacts, ...myComments].map((row) => row.post));

    // Connects who reacted or commented, the closest one named first.
    const people = new Map();
    const note = (post, person, how) => {
        if (!people.has(post)) people.set(post, new Map());
        const seen = people.get(post);
        seen.set(person, seen.has(person) && seen.get(person) !== how ? 'both' : how);
    };
    theirReacts.forEach((row) => note(row.post, row.profile, 'react'));
    theirComments.forEach((row) => row.author && note(row.post, row.author, 'comment'));
    const social = new Map();
    for (const [post, seen] of people) {
        const sorted = [...seen.keys()].sort((a, b) => (taste.authorPoints.get(b) || 0) - (taste.authorPoints.get(a) || 0));
        const kinds = new Set(seen.values());
        social.set(post, { count: seen.size, who: sorted[0], how: kinds.size === 1 ? [...kinds][0] : 'both' });
    }

    const resurfaced = new Set();
    for (const row of theirComments) {
        const when = seenAt.get(row.post);
        if (when && new Date(row.createdAt).getTime() > when) resurfaced.add(row.post);
    }

    const reporters = new Map();
    const mine = new Set();
    for (const row of reports) {
        if (String(row.reportedBy) === me) mine.add(row.targetPost);
        if (!reporters.has(row.targetPost)) reporters.set(row.targetPost, new Map());
        reporters.get(row.targetPost).set(String(row.reportedBy), new Date(row.createdAt).getTime());
    }
    const reported = await demotedBy(reporters);

    const profileMatch = new Map();
    for (const row of authorRows) {
        const match = matchPlaces(taste.places, placesOf(row));
        if (match) profileMatch.set(String(row.id), match);
    }

    return {
        seen: new Set(seenAt.keys()),
        engaged,
        social,
        resurfaced,
        reported,
        mutuals: countBy(mutualRows, 'profile'),
        profileMatch,
        mine,
    };
};

module.exports = {
    buildTaste,
    loadTaste,
    forgetTaste,
    loadSignals,
    placesOf,
    matchPlaces,
    isCloseRelation,
    countBy,
};
