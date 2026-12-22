// How the home feed orders posts for one person.
//
// Pure functions: no database and no clock of their own, so the same input
// always gives the same order and every rule can be tested.
//
// Each post gets six marks between 0 and 1:
//   affinity    who posted it: a close connect, a connect, someone followed,
//               someone with mutual connects, and how much the viewer reacts
//               to, comments on and chats with that person
//   interest    what it is about, against the topics the viewer likes
//   recency     how new it is
//   engagement  how much reaction it got from everyone
//   social      how many of the viewer's own connects reacted or commented
//   profile     same workplace, school or area as the author
// The marks are added with the weights below. The total is then lowered for
// posts the viewer has already seen, topics and people they asked to see less
// of, and posts flagged or reported. A last pass spreads authors and topics
// out so one busy account cannot fill the screen.

const WEIGHTS = {
    affinity: 0.3,
    interest: 0.22,
    recency: 0.22,
    engagement: 0.12,
    social: 0.09,
    profile: 0.05,
};

const RELATION_BASE = {
    self: 0.5,
    close: 0.9,
    connect: 0.62,
    following: 0.45,
    mutual: 0.12,
    none: 0.05,
};
/** An official account nobody follows yet still ranks above a stranger. */
const OFFICIAL_BASE = 0.2;
/** Extra affinity from mutual connects, reached little by little. */
const MUTUAL_GAIN = 0.2;
const MUTUAL_SCALE = 3;
/** Extra affinity from the viewer's own reactions, comments and chats. */
const CLOSENESS_GAIN = 0.38;
const CLOSENESS_SCALE = 5;

const HOUR_MS = 3600000;
/** Most of the recency mark is gone after a day and a half... */
const FAST_HALF_LIFE_H = 36;
/** ...the rest fades over two weeks, so old posts still keep their order. */
const SLOW_HALF_LIFE_H = 24 * 14;
const FAST_SHARE = 0.7;

const COMMENT_POINTS = 2;
const SHARE_POINTS = 3;
/** Engagement is measured against the busiest posts on offer, never below this. */
const MIN_ENGAGEMENT_SCALE = 8;
const SOCIAL_SCALE = 1.6;
const HASHTAG_GAIN = 0.35;
const PROFILE_MATCH = { work: 0.7, school: 0.55, area: 0.35 };

const OWN_FRESH_H = 2;
const OWN_FRESH_FLOOR = 0.9;
const OWN_STALE_H = 24;
const OWN_STALE_FACTOR = 0.25;
const SEEN_FACTOR = 0.4;
/** A seen post comes back when the viewer's connects comment on it afterwards. */
const RESURFACED_FACTOR = 0.8;
const TOPIC_DISLIKE = 0.6;
const AUTHOR_DISLIKE = 0.5;
const AUTHOR_DISLIKE_SCALE = 4;
const FLAGGED_FACTOR = 0.5;
const REPORTED_FACTOR = 0.3;
const JITTER = 0.03;

/** Only the top of the list is spread out; nobody scrolls further in one visit. */
const DIVERSITY_HEAD = 250;
const AUTHOR_WINDOW = 9;
const AUTHOR_REPEAT = 0.6;
const AUTHOR_ADJACENT = 0.5;
const TOPIC_WINDOW = 2;
const TOPIC_REPEAT = 0.92;
/** The same words by the same author, or the same post shared again. */
const SAME_THING = 0.3;

/** How many posts keep the facts behind their place, for "Why am I seeing this?". */
const CONTEXT_KEEP = 200;

const clamp01 = (value) => Math.max(0, Math.min(1, value));
const saturate = (value, scale) => (value > 0 ? 1 - Math.exp(-value / scale) : 0);

const relationOf = (authorId, viewer) => {
    if (!authorId) return 'none';
    if (authorId === viewer.profileId) return 'self';
    if (viewer.close?.has(authorId)) return 'close';
    if (viewer.connects?.has(authorId)) return 'connect';
    if (viewer.following?.has(authorId)) return 'following';
    if ((viewer.mutuals?.get(authorId) || 0) > 0) return 'mutual';
    return 'none';
};

const engagementPoints = (post) =>
    (Number(post.reacts) || 0) + COMMENT_POINTS * (Number(post.comments) || 0) + SHARE_POINTS * (Number(post.shares) || 0);

/** The engagement of a post near the top of the pool (95th percentile). */
const engagementScale = (posts) => {
    if (!posts.length) return MIN_ENGAGEMENT_SCALE;
    const points = posts.map(engagementPoints).sort((a, b) => a - b);
    return Math.max(MIN_ENGAGEMENT_SCALE, points[Math.min(points.length - 1, Math.floor(points.length * 0.95))]);
};

const recencyOf = (ageHours) =>
    FAST_SHARE * 0.5 ** (ageHours / FAST_HALF_LIFE_H) + (1 - FAST_SHARE) * 0.5 ** (ageHours / SLOW_HALF_LIFE_H);

// A steady number between 0 and 1 for a string (FNV-1a), for the small shuffle.
const unitHash = (text) => {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) / 4294967295;
};

/**
 * The six marks, the total and the facts behind it for one post.
 * `viewer` is the object built by services/feed/viewerContext.js.
 */
const scorePost = (post, viewer, { now, scale = MIN_ENGAGEMENT_SCALE, seed = '', weights = WEIGHTS } = {}) => {
    const authorId = post.authorId ? String(post.authorId) : '';
    const relation = relationOf(authorId, viewer);
    const ageHours = Math.max(0, (now - post.createdAt) / HOUR_MS);
    const topics = Array.isArray(post.topics) ? post.topics : [];

    // Who posted it.
    const mutual = viewer.mutuals?.get(authorId) || 0;
    let base = RELATION_BASE[relation];
    if (relation === 'mutual') base += MUTUAL_GAIN * saturate(mutual, MUTUAL_SCALE);
    const stranger = relation === 'none' || relation === 'mutual';
    if (stranger && post.isOfficial) base = Math.max(base, OFFICIAL_BASE);
    const authorPoints = relation === 'self' ? 0 : viewer.authorPoints?.get(authorId) || 0;
    const closeness = saturate(authorPoints, CLOSENESS_SCALE);
    const affinity = clamp01(base + CLOSENESS_GAIN * closeness);

    // What it is about.
    let miss = 1;
    let disliked = 0;
    let topic = null;
    let topicWeight = 0;
    for (const key of topics) {
        const weight = viewer.interests?.get(key) || 0;
        if (weight > 0) {
            miss *= 1 - Math.min(1, weight);
            if (weight > topicWeight) {
                topicWeight = weight;
                topic = key;
            }
        } else if (-weight > disliked) {
            disliked = Math.min(1, -weight);
        }
    }
    if (viewer.hashtags?.size && Array.isArray(post.hashtags) && post.hashtags.some((tag) => viewer.hashtags.has(tag))) {
        miss *= 1 - HASHTAG_GAIN;
    }
    const interest = 1 - miss;

    const recency = recencyOf(ageHours);
    const points = engagementPoints(post);
    const engagement = clamp01(Math.log1p(points) / Math.log1p(scale));
    const proof = viewer.social?.get(post.id);
    const social = saturate(proof?.count || 0, SOCIAL_SCALE);

    let profile = 0;
    const match = relation === 'self' ? null : viewer.profileMatch?.get(authorId);
    if (match) {
        let apart = 1;
        for (const key of Object.keys(PROFILE_MATCH)) if (match[key]) apart *= 1 - PROFILE_MATCH[key];
        profile = 1 - apart;
    }

    const parts = {
        relation: weights.affinity * Math.min(base, 1),
        interact: weights.affinity * (affinity - Math.min(base, 1)),
        topic: weights.interest * interest,
        new: weights.recency * recency,
        popular: weights.engagement * engagement,
        social: weights.social * social,
        profile: weights.profile * profile,
    };
    let score = parts.relation + parts.interact + parts.topic + parts.new + parts.popular + parts.social + parts.profile;

    const ownFresh = relation === 'self' && ageHours <= OWN_FRESH_H;
    if (ownFresh) score = Math.max(score, OWN_FRESH_FLOOR);
    if (relation === 'self' && ageHours > OWN_STALE_H) score *= OWN_STALE_FACTOR;

    const consumed = !ownFresh && (viewer.seen?.has(post.id) || viewer.engaged?.has(post.id));
    const resurfaced = consumed && Boolean(viewer.resurfaced?.has(post.id));
    // `seenFactors`: how far down one seen item goes, when the feed knows
    // more than "seen" (a video watched to the end sinks further).
    if (consumed) score *= resurfaced ? RESURFACED_FACTOR : viewer.seenFactors?.get(post.id) ?? SEEN_FACTOR;
    if (disliked) score *= 1 - TOPIC_DISLIKE * disliked;
    if (authorPoints < 0) score *= 1 - AUTHOR_DISLIKE * Math.min(1, -authorPoints / AUTHOR_DISLIKE_SCALE);
    if (post.flagged && stranger) score *= FLAGGED_FACTOR;
    if (viewer.reported?.has(post.id)) score *= REPORTED_FACTOR;
    if (seed) score *= 1 + JITTER * (2 * unitHash(`${seed}:${post.id}`) - 1);

    return {
        id: post.id,
        authorId,
        score,
        topic: topics[0] || null,
        same: Array.isArray(post.same) ? post.same : [],
        facts: {
            relation,
            official: Boolean(stranger && post.isOfficial),
            mutual,
            closeness,
            interest,
            likedTopic: topic,
            picked: Boolean(topic && viewer.picked?.has(topic)),
            social: proof?.count || 0,
            who: proof?.who || null,
            how: proof?.how || null,
            popular: engagement,
            points,
            ageHours,
            profile,
            resurfaced,
            parts,
        },
    };
};

// Facts worth telling the viewer, each with the least it must reach.
const WHY_RULES = [
    ['interact', (facts) => facts.closeness >= 0.25],
    ['topic', (facts) => facts.interest >= 0.2 && Boolean(facts.likedTopic)],
    ['social', (facts) => facts.social >= 1],
    ['popular', (facts) => facts.popular >= 0.6 && facts.points >= 5],
    ['new', (facts) => facts.ageHours <= 24],
    ['profile', (facts) => facts.profile > 0],
];
const WHY_MAX = 4;

/**
 * What to keep about a ranked post so its place can be explained later
 * (services/feed/explain.js turns this into words). `alone`: the viewer has
 * nobody in their circle, so every post is a suggestion and a plain
 * "Suggested for you" or "Popular on Connect" on each card would say nothing.
 */
const contextOf = ({ facts }, { alone = false } = {}) => {
    const { relation } = facts;
    const why = WHY_RULES.filter(([, applies]) => applies(facts))
        .sort((a, b) => facts.parts[b[0]] - facts.parts[a[0]])
        .map(([kind]) => kind);
    // The viewer's tie to the author comes first: it is the plainest reason.
    if (relation !== 'none' || facts.official) why.unshift('relation');

    // A post from outside the viewer's circle says on the card why it is there.
    let headline = null;
    if (relation === 'none' || relation === 'mutual') {
        if (facts.social >= 1) headline = 'social';
        else if (facts.interest >= 0.25 && facts.likedTopic) headline = 'topic';
        else if (relation === 'mutual' || facts.profile > 0) headline = 'know';
        // The two plain labels would sit on every card of someone with no circle.
        else if (alone) headline = null;
        else if (facts.popular >= 0.6 && facts.points >= 5) headline = 'popular';
        else headline = 'suggested';
    }

    return {
        relation,
        official: facts.official,
        headline,
        why: why.slice(0, WHY_MAX),
        topic: facts.likedTopic,
        picked: facts.picked,
        social: facts.social,
        who: facts.who,
        how: facts.how,
        mutual: facts.mutual,
        resurfaced: facts.resurfaced,
    };
};

const powers = (factor, upTo) => Array.from({ length: upTo + 1 }, (_, n) => factor ** n);
const AUTHOR_POWERS = powers(AUTHOR_REPEAT, AUTHOR_WINDOW);
const TOPIC_POWERS = powers(TOPIC_REPEAT, TOPIC_WINDOW);

/**
 * Spreads authors and topics out. The list comes in best first; a post by an
 * author who was just shown counts for less, so others get in between, and a
 * post that says what one above it already said waits further down.
 *
 * Authors, topics and "same thing" keys are numbered first, so the search for
 * each next place compares small numbers only: this runs on every ranking.
 */
const diversify = (scored, head = DIVERSITY_HEAD) => {
    const numbers = new Map();
    const numberOf = (kind, key) => {
        if (!key) return -1;
        const name = kind + key;
        let number = numbers.get(name);
        if (number === undefined) {
            number = numbers.size;
            numbers.set(name, number);
        }
        return number;
    };
    const pool = scored.slice(0, head).map((item) => ({
        item,
        score: item.score,
        author: numberOf('a:', item.authorId),
        topic: numberOf('t:', item.topic),
        same: (item.same || []).map((key) => numberOf('s:', key)),
    }));
    // How often each author and topic sits in the last few places.
    const inWindow = new Uint8Array(numbers.size);
    const told = new Uint8Array(numbers.size);
    const recentAuthors = [];
    const recentTopics = [];
    const push = (recent, number, size) => {
        recent.push(number);
        if (number >= 0) inWindow[number] += 1;
        if (recent.length > size) {
            const gone = recent.shift();
            if (gone >= 0) inWindow[gone] -= 1;
        }
    };

    const out = [];
    let lastAuthor = -1;
    while (pool.length) {
        let best = 0;
        let bestValue = -Infinity;
        for (let i = 0; i < pool.length; i += 1) {
            const entry = pool[i];
            // Sorted best first and a repeat only lowers a post: nothing below can win.
            if (entry.score <= bestValue) break;
            let value = entry.score;
            if (entry.author >= 0) {
                value *= AUTHOR_POWERS[inWindow[entry.author]];
                if (entry.author === lastAuthor) value *= AUTHOR_ADJACENT;
            }
            if (entry.topic >= 0) value *= TOPIC_POWERS[inWindow[entry.topic]];
            const { same } = entry;
            for (let k = 0; k < same.length; k += 1) {
                if (told[same[k]]) {
                    value *= SAME_THING;
                    break;
                }
            }
            if (value > bestValue) {
                bestValue = value;
                best = i;
            }
        }
        const picked = pool[best];
        pool.splice(best, 1);
        out.push(picked.item);
        push(recentAuthors, picked.author, AUTHOR_WINDOW);
        push(recentTopics, picked.topic, TOPIC_WINDOW);
        lastAuthor = picked.author;
        for (let k = 0; k < picked.same.length; k += 1) told[picked.same[k]] = 1;
    }
    return out.concat(scored.slice(head));
};

/**
 * Orders `posts` for `viewer`. Hidden posts and snoozed authors are left out.
 * Returns ids best first, and the facts behind the first CONTEXT_KEEP places.
 *
 * posts:  [{ id, authorId, createdAt (ms), topics, hashtags, reacts, comments,
 *            shares, isOfficial, flagged, same }]
 * `weights`: the share of each mark, when it is not the home feed's own
 * (the video feed leans more on interest: services/feed/watchFeedService.js).
 * `same` lists keys a post shares with others that say the same thing (the
 * same words by one author, a post and its re-shares): one of them is enough
 * near the top.
 */
const rankFeed = (posts, viewer, { now = Date.now(), seed = '', weights = WEIGHTS } = {}) => {
    const shown = posts.filter(
        (post) => !viewer.hidden?.has(post.id) && !(post.authorId && viewer.snoozed?.has(String(post.authorId))),
    );
    const scale = engagementScale(shown);
    const scored = shown
        .map((post) => scorePost(post, viewer, { now, scale, seed, weights }))
        .sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : -1));
    const ordered = diversify(scored);
    const contexts = new Map();
    const alone = !(viewer.connects?.size || viewer.following?.size || viewer.close?.size);
    ordered.slice(0, CONTEXT_KEEP).forEach((item) => contexts.set(item.id, contextOf(item, { alone })));
    return { ids: ordered.map((item) => item.id), contexts, scored: ordered };
};

/** Newest first, for people who turned ranking off. Same things left out. */
const recentFeed = (posts, viewer) => {
    const ids = posts
        .filter((post) => !viewer.hidden?.has(post.id) && !(post.authorId && viewer.snoozed?.has(String(post.authorId))))
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
        .map((post) => post.id);
    return { ids, contexts: new Map() };
};

module.exports = {
    WEIGHTS,
    rankFeed,
    recentFeed,
    scorePost,
    contextOf,
    diversify,
    relationOf,
    engagementScale,
    recencyOf,
};
