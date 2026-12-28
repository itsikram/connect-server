// The video feed: which videos a person is offered, in what order, and why.
//
// It works the way the home feed does (services/feed/feedService.js), with
// the same ranker and the same taste, so what someone likes in posts shapes
// their videos and the other way round:
//
//   videos on offer  newest videos they may see, plus the newest from their
//                    own circle and from the people they follow
//   ranking          services/feed/ranker.js with WATCH_WEIGHTS: what a video
//                    is about counts for more than who posted it
//   watch time       a video already played is shown lower next time
//                    (services/feed/watchViews.js)
//   one visit        the order is kept under a visit id, so page 2 continues
//                    the list page 1 came from
const crypto = require('crypto');
const { prisma } = require('../../utils/db');
const cache = require('../../utils/cache');
const { CONTENT_TAGS } = require('../../utils/cacheResponse');
const { officialIds } = require('../../utils/officialConnect');
const { profileArgs, commentInclude, watchInclude, shapeWatch, audienceWhere, publicWhere } = require('../contentShape');
const { rankFeed, recentFeed } = require('./ranker');
const { explain } = require('./explain');
const { loadPrefs } = require('./feedbackStore');
const { loadTaste, placesOf, matchPlaces, countBy } = require('./viewerContext');
const { watchFactsFor } = require('./watchFacts');
const { viewsOf, verdictOf } = require('./watchViews');

/**
 * The share of each mark for videos. People open the video screen to find
 * something to watch, more than to catch up with their circle: interest and
 * how well a video does count for more than in the home feed, the author less.
 */
const WATCH_WEIGHTS = {
    affinity: 0.2,
    interest: 0.32,
    recency: 0.17,
    engagement: 0.17,
    social: 0.1,
    profile: 0.04,
};

/**
 * A video watched to the end, or left in its first seconds, goes far down:
 * there is little reason to offer either again while unseen videos wait.
 * One left half way keeps the home feed's milder "seen" factor.
 */
const FINISHED_FACTOR = 0.15;

const CIRCLE_VIDEOS = 300;
const PUBLIC_VIDEOS = 400;
const CIRCLE_MAX = 1000;
/** A visit holds this many videos; enough for a long scroll. */
const VISIT_VIDEOS = 300;

// As in the home feed: a ranking is reused for 45 seconds and is not dropped
// by every reaction; the person's own actions drop it at once.
const RANK_TTL_MS = 45 * 1000;
const VISIT_TTL_MS = 20 * 60 * 1000;
const PAGE_TTL_MS = 60 * 1000;
const PAGE_TAGS = [...CONTENT_TAGS, 'FeedFeedback'];
const REFRESH_MIN_MS = 5 * 1000;

const POOL_SELECT = { id: true, createdAt: true, updatedAt: true, author: true };
const newestFirst = { createdAt: 'desc' };
const readPool = (where, take) => prisma.watch.findMany({ where, orderBy: newestFirst, take, select: POOL_SELECT });

const tally = (rows) => new Map(rows.map((row) => [row.watch, row._count._all]));
const loadCounts = async (ids) => {
    if (!ids.length) return { reacts: new Map(), comments: new Map(), shares: new Map() };
    const of = (model) => model.groupBy({ by: ['watch'], where: { watch: { in: ids } }, _count: { _all: true } });
    const [reacts, comments, shares] = await Promise.all([of(prisma.watchReact), of(prisma.comment), of(prisma.watchShare)]);
    return { reacts: tally(reacts), comments: tally(comments), shares: tally(shares) };
};

/** A pool row and what is known about it -> the plain item ranker.rankFeed reads. */
const toCandidate = (row, facts, counts, official) => {
    const id = String(row.id);
    const authorId = row.author ? String(row.author) : '';
    return {
        id,
        authorId,
        createdAt: new Date(row.createdAt).getTime(),
        topics: facts?.topics || [],
        hashtags: facts?.hashtags || [],
        same: facts?.same || [],
        flagged: Boolean(facts?.flagged),
        reacts: counts.reacts.get(id) || 0,
        comments: counts.comments.get(id) || 0,
        shares: counts.shares.get(id) || 0,
        isOfficial: official.has(authorId),
    };
};

/**
 * Signals for the videos on offer, in the shape ranker.scorePost reads: which
 * of them the person has played or responded to, which their connects reacted
 * to or commented on, and which authors they share connects or places with.
 */
const loadWatchSignals = async ({ profileId, videos, connects = [], taste }) => {
    const me = String(profileId);
    const ids = videos.map((video) => video.id);
    const empty = {
        seen: new Set(), seenFactors: new Map(), engaged: new Set(), social: new Map(), resurfaced: new Set(),
        reported: new Set(), mutuals: new Map(), profileMatch: new Map(),
    };
    if (!ids.length) return empty;

    const circle = connects.map(String).filter((id) => id !== me);
    const inCircle = new Set(circle);
    const authors = [...new Set(videos.map((video) => video.authorId).filter((id) => id && id !== me))];
    const strangers = authors.filter((id) => !inCircle.has(id));
    const hasPlaces = taste.places.work.size || taste.places.school.size || taste.places.area.size;

    const us = [me, ...circle];
    const [views, reacts, comments, mutualRows, authorRows] = await Promise.all([
        // Watch time is an extra: without its table the feed still ranks.
        viewsOf(me, ids).catch(() => new Map()),
        prisma.watchReact.findMany({ where: { watch: { in: ids }, profile: { in: us } }, select: { watch: true, profile: true } }),
        prisma.comment.findMany({ where: { watch: { in: ids }, author: { in: us } }, select: { watch: true, author: true, createdAt: true } }),
        circle.length && strangers.length
            ? prisma.profileConnect.groupBy({ by: ['profile'], where: { profile: { in: strangers }, connect: { in: circle } }, _count: { _all: true } })
            : [],
        hasPlaces && authors.length
            ? prisma.profile.findMany({ where: { id: { in: authors } }, select: { id: true, workPlaces: true, schools: true, presentAddress: true, permanentAddress: true } })
            : [],
    ]);

    const engaged = new Set();
    // Connects who reacted or commented, the closest one named first.
    const people = new Map();
    const note = (watch, person, how) => {
        if (String(person) === me) {
            engaged.add(watch);
            return;
        }
        if (!people.has(watch)) people.set(watch, new Map());
        const seen = people.get(watch);
        seen.set(person, seen.has(person) && seen.get(person) !== how ? 'both' : how);
    };
    reacts.forEach((row) => note(row.watch, row.profile, 'react'));
    comments.forEach((row) => row.author && note(row.watch, row.author, 'comment'));
    const social = new Map();
    for (const [watch, seen] of people) {
        const sorted = [...seen.keys()].sort((a, b) => (taste.authorPoints.get(b) || 0) - (taste.authorPoints.get(a) || 0));
        const kinds = new Set(seen.values());
        social.set(watch, { count: seen.size, who: sorted[0], how: kinds.size === 1 ? [...kinds][0] : 'both' });
    }

    // A watched video comes back when a connect comments on it afterwards.
    const resurfaced = new Set();
    for (const row of comments) {
        const when = views.get(row.watch)?.at;
        if (when && String(row.author) !== me && new Date(row.createdAt).getTime() > when) resurfaced.add(row.watch);
    }

    const profileMatch = new Map();
    for (const row of authorRows) {
        const match = matchPlaces(taste.places, placesOf(row));
        if (match) profileMatch.set(String(row.id), match);
    }

    const seenFactors = new Map();
    for (const [watch, view] of views) if (verdictOf(view)) seenFactors.set(watch, FINISHED_FACTOR);

    return {
        seen: new Set(views.keys()),
        seenFactors,
        engaged,
        social,
        resurfaced,
        reported: new Set(),
        mutuals: countBy(mutualRows, 'profile'),
        profileMatch,
    };
};

const unique = (rows) => [...new Map(rows.map((row) => [row.id, row])).values()];

const visitKey = (profileId, visit) => `watchvisit:${profileId}:${visit}`;
const lastVisitKey = (profileId) => `watchvisit:${profileId}:last`;
// `watchrank:<profile>:` is dropped by feedService.invalidateFeed.
const rankKey = (profileId, lists, order) =>
    `watchrank:${profileId}:${order}:${crypto.createHash('sha1').update(JSON.stringify([lists.connects, lists.blocked, lists.hidden])).digest('base64url').slice(0, 16)}`;

const lastRefresh = new Map();
const mayRefresh = (profileId) => {
    const now = Date.now();
    if (now - (lastRefresh.get(profileId) || 0) < REFRESH_MIN_MS) return false;
    if (lastRefresh.size > 20000) lastRefresh.clear();
    lastRefresh.set(profileId, now);
    return true;
};

/** The person's connects without the official accounts everyone is connected to. */
const circleOf = async (lists) => {
    const official = await officialIds();
    return { official, connects: lists.connects.map(String).filter((id) => !official.has(id)) };
};

/**
 * Orders `rows` (videos read with POOL_SELECT) for one person: the marks of
 * the ranker, or newest first for people who turned ranking off. Every list
 * of videos goes through here, so a video has the same standing wherever it
 * is shown.
 *
 * `found`: the person asked for these videos (a search). One they already
 * watched is then as welcome as any other, where the feed would move it down,
 * and what they hid from their feed can still be found.
 */
const rankRows = async ({ profile, prefs, rows, taste, connects, official, seed, found = false }) => {
    const me = String(profile._id);
    const light = rows.map((row) => ({ id: String(row.id), authorId: row.author ? String(row.author) : '' }));
    const [facts, counts, signals] = await Promise.all([
        watchFactsFor(rows),
        loadCounts(light.map((video) => video.id)),
        loadWatchSignals({ profileId: me, videos: light, connects, taste }),
    ]);
    const videos = rows.map((row) => toCandidate(row, facts.get(String(row.id)), counts, official));

    const viewer = {
        ...taste,
        ...signals,
        ...(found ? { seen: new Set(), seenFactors: new Map(), engaged: new Set(), resurfaced: new Set() } : {}),
        connects: new Set(connects),
        hidden: new Set(found ? [] : prefs.watchHidden.keys()),
        snoozed: new Set(found ? [] : prefs.snoozed.keys()),
    };
    return prefs.order === 'recent' ? recentFeed(videos, viewer) : rankFeed(videos, viewer, { seed, weights: WATCH_WEIGHTS });
};

/** Ranks every video on offer for one person: one "visit". */
const buildVisit = async ({ profile, lists, prefs }) => {
    const me = String(profile._id);
    const where = audienceWhere(me, lists);
    const { official, connects } = await circleOf(lists);
    const circle = [...new Set([me, ...connects])].slice(0, CIRCLE_MAX);
    const from = (authors) => readPool({ AND: [where, { author: { in: authors } }] }, CIRCLE_VIDEOS);

    const [taste, fromAll, fromCircle] = await Promise.all([loadTaste(profile, prefs), readPool(where, PUBLIC_VIDEOS), from(circle)]);
    const known = new Set(circle);
    const followed = [...taste.following].filter((id) => !known.has(id)).slice(0, CIRCLE_MAX);
    let rows = unique([...fromAll, ...fromCircle, ...(followed.length ? await from(followed) : [])]);
    let fallback = false;
    if (!rows.length) {
        // Nothing they may see from anyone they know: public videos only.
        rows = await readPool(publicWhere(lists), PUBLIC_VIDEOS);
        fallback = rows.length > 0;
    }

    const visit = crypto.randomBytes(9).toString('base64url');
    const ranked = await rankRows({ profile, prefs, rows, taste, connects, official, seed: visit });

    return {
        visit,
        order: prefs.order,
        ids: ranked.ids.slice(0, VISIT_VIDEOS),
        contexts: ranked.contexts,
        fallback,
        coldStart: taste.learned.length === 0 && taste.picked.size === 0,
    };
};

const FEED_AUTHOR = profileArgs(
    ['fullName', 'displayName', 'username', 'nickname', 'profilePic', 'isOfficial', 'isVerified', 'isActive'],
    ['firstName', 'surname'],
);
const FEED_COMMENT_AUTHOR = profileArgs(
    ['profilePic', 'fullName', 'displayName', 'username', 'nickname'],
    ['firstName', 'surname'],
);
const FEED_COMMENT_LIMIT = 50;
const FEED_WATCH_INCLUDE = watchInclude({
    author: FEED_AUTHOR,
    comments: commentInclude(FEED_COMMENT_AUTHOR),
    commentsExtra: { orderBy: { createdAt: 'desc' }, take: FEED_COMMENT_LIMIT },
});

/**
 * Full videos for `ids`, in that order, each with `feedContext`. The audience
 * rules run again here, and videos hidden or by someone snoozed since the
 * visit began are left out.
 */
const loadPage = async ({ ids, where, contexts, prefs }) => {
    if (!ids.length) return [];
    const whoIds = [...new Set(ids.map((id) => contexts.get(id)?.who).filter(Boolean))];
    const [found, whoRows] = await Promise.all([
        prisma.watch.findMany({ where: { AND: [{ id: { in: ids } }, where] }, include: FEED_WATCH_INCLUDE }),
        whoIds.length ? prisma.profile.findMany({ where: { id: { in: whoIds } }, select: { id: true, fullName: true } }) : [],
    ]);
    const byId = new Map(found.map(shapeWatch).map((row) => [String(row.id), row]));
    const whoNames = new Map(whoRows.map((row) => [String(row.id), row.fullName]));

    return ids
        .map((id) => byId.get(String(id)))
        .filter((video) => video && !prefs.watchHidden.has(String(video.id)) && !prefs.snoozed.has(String(video.author?._id || '')))
        .map((video) => {
            const context = contexts.get(video.id);
            const told = context && explain(context, { author: video.author?.fullName, who: whoNames.get(context.who) }, 'video');
            return { ...video, feedContext: told || { reason: null, why: [] } };
        });
};

/**
 * One page of the video feed. `visit` and `refresh` work as in
 * feedService.getFeedPage.
 */
const getWatchFeedPage = async ({ profile, lists, page = 1, limit = 10, visit, refresh = false }) => {
    const me = String(profile._id);
    const prefs = await loadPrefs(me);
    const where = audienceWhere(me, lists);
    const start = (page - 1) * limit;

    let current;
    if (page > 1) {
        const known = (visit && cache.get(visitKey(me, visit))) || cache.get(visitKey(me, cache.get(lastVisitKey(me))));
        if (known && known.order === prefs.order) current = known;
    }
    if (!current) {
        const key = rankKey(me, lists, prefs.order);
        if (page === 1 && refresh && mayRefresh(me)) cache.remove(key);
        current = await cache.wrap(key, RANK_TTL_MS, [], () => buildVisit({ profile, lists, prefs }));
        cache.set(visitKey(me, current.visit), current, VISIT_TTL_MS, []);
        cache.set(lastVisitKey(me), current.visit, VISIT_TTL_MS, []);
    }

    const ids = current.ids.slice(start, start + limit);
    // Past the end there is nothing to load, or to keep
    const watches = !ids.length ? [] : await cache.wrap(`watchpage:${me}:${current.visit}:${start}:${limit}`, PAGE_TTL_MS, PAGE_TAGS, () =>
        loadPage({ ids, where, contexts: current.contexts, prefs }),
    );
    return {
        watches,
        hasMore: start + limit < current.ids.length,
        coldStart: current.coldStart,
        fallback: current.fallback,
        visit: current.visit,
        order: current.order,
    };
};

/**
 * The person's videos in feed order, best first: the ids only. For the lists
 * of videos outside the feed (the player's Connect playlist), so they open
 * with what the feed would show, not with whatever is newest.
 *
 * It is the ranking the feed itself holds for 45 seconds, so opening the
 * player after the video screen costs nothing more. It starts no visit: the
 * feed's own paging is left alone.
 *
 * `visible`: everything the person may see. When the feed has fewer than
 * `limit` videos for them, the newest of those fill the list up (their own
 * "connects only" videos are an example: theirs to play, but never offered
 * to them by the feed). What they hid or snoozed stays out there as well.
 */
const rankedWatchIds = async ({ profile, lists, visible, limit = VISIT_VIDEOS }) => {
    const me = String(profile._id);
    const prefs = await loadPrefs(me);
    const current = await cache.wrap(rankKey(me, lists, prefs.order), RANK_TTL_MS, [], () => buildVisit({ profile, lists, prefs }));
    const ids = current.ids
        .filter((id) => !prefs.watchHidden.has(String(id)))
        .slice(0, Math.max(0, limit));
    if (!visible || ids.length >= limit) return ids;

    const left = [...ids, ...prefs.watchHidden.keys()];
    const snoozed = [...prefs.snoozed.keys()];
    const more = await prisma.watch.findMany({
        where: {
            AND: [
                visible,
                ...(left.length ? [{ id: { notIn: left } }] : []),
                ...(snoozed.length ? [{ OR: [{ author: null }, { author: { notIn: snoozed } }] }] : []),
            ],
        },
        orderBy: newestFirst,
        take: limit - ids.length,
        select: { id: true },
    });
    return [...ids, ...more.map((row) => String(row.id))];
};

/** A search looks at this many of the newest matches. */
const FOUND_VIDEOS = 200;

/**
 * Videos a search found, in the order the feed would give them. `where` is
 * the whole search: what it matched and what this person may see. Returns
 * ids, best first. The same search gives the same order (the small shuffle is
 * tied to `seed`, the words searched for).
 */
const rankFoundWatches = async ({ profile, lists, where, seed = '', limit = 10 }) => {
    const me = String(profile._id);
    const prefs = await loadPrefs(me);
    const [rows, taste, { official, connects }] = await Promise.all([
        readPool(where, FOUND_VIDEOS),
        loadTaste(profile, prefs),
        circleOf(lists),
    ]);
    if (!rows.length) return [];
    const ranked = await rankRows({ profile, prefs, rows, taste, connects, official, seed: `search:${seed}`, found: true });
    return ranked.ids.slice(0, Math.max(0, limit));
};

module.exports = {
    getWatchFeedPage, buildVisit, rankedWatchIds, rankFoundWatches, loadWatchSignals, toCandidate,
    WATCH_WEIGHTS, VISIT_VIDEOS, FOUND_VIDEOS,
};
