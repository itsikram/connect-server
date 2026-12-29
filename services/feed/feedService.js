// The home feed: which posts a person is offered, in what order, and why.
//
//   posts on offer   newest posts they may see, plus the newest from their own
//                    circle so a busy public feed cannot push connects out
//   ranking          services/feed/ranker.js, from the person's taste and the
//                    signals of those posts (services/feed/viewerContext.js)
//   one visit        the order is kept under a visit id, so page 2 continues
//                    the list page 1 came from: no repeats, no gaps
//   each page        full posts loaded fresh, with the audience rules applied
//                    again, each carrying the reason for its place
const crypto = require('crypto');
const { prisma } = require('../../utils/db');
const cache = require('../../utils/cache');
const { CONTENT_TAGS } = require('../../utils/cacheResponse');
const { officialIds } = require('../../utils/officialConnect');
const { profileArgs, commentInclude, postInclude, shapePost, audienceWhere, publicWhere, visibleWhere, hideClosedParents } = require('../contentShape');
const { rankFeed, recentFeed } = require('./ranker');
const { explain } = require('./explain');
const { loadPrefs } = require('./feedbackStore');
const { loadTaste, forgetTaste, loadSignals } = require('./viewerContext');
const { factsFor } = require('./postFacts');

/** Newest posts from the person's own circle, and from everyone they may see. */
const CIRCLE_POSTS = 300;
const PUBLIC_POSTS = 400;
const CIRCLE_MAX = 1000;
/** A visit holds this many posts (30 pages); enough for a long scroll. */
const VISIT_POSTS = 300;

// A ranking is reused for 45 seconds. It is not dropped on every write the
// way cached pages are: ranking is the costly part, and reactions arriving
// all day would otherwise recompute it on every request. The person's own
// actions (a new post, hiding a post, a pull to refresh) drop it at once.
const RANK_TTL_MS = 45 * 1000;
const VISIT_TTL_MS = 20 * 60 * 1000;
const PAGE_TTL_MS = 60 * 1000;
const PAGE_TAGS = [...CONTENT_TAGS, 'FeedFeedback'];
/** A pull to refresh re-ranks at most this often. */
const REFRESH_MIN_MS = 5 * 1000;

// The posts on offer are read as ids and dates only. What each one says comes
// from services/feed/postFacts.js, which reads a caption once per version.
const POOL_SELECT = { id: true, createdAt: true, updatedAt: true, author: true };
const newestFirst = { createdAt: 'desc' };
const readPool = (where, take) => prisma.post.findMany({ where, orderBy: newestFirst, take, select: POOL_SELECT });

// Reactions, comments and shares of the posts on offer. Counted here by post
// id (three index lookups) instead of as relation counts on the post query,
// which would add up every reaction in the table on each request.
const tally = (rows) => new Map(rows.map((row) => [row.post, row._count._all]));
const loadCounts = async (ids) => {
    if (!ids.length) return { reacts: new Map(), comments: new Map(), shares: new Map() };
    const of = (model) => model.groupBy({ by: ['post'], where: { post: { in: ids } }, _count: { _all: true } });
    const [reacts, comments, shares] = await Promise.all([of(prisma.postReact), of(prisma.comment), of(prisma.postShare)]);
    return { reacts: tally(reacts), comments: tally(comments), shares: tally(shares) };
};

/** A pool row and what is known about it -> the plain post ranker.rankFeed reads. */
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

const unique = (rows) => [...new Map(rows.map((row) => [row.id, row])).values()];

const visitKey = (profileId, visit) => `feedvisit:${profileId}:${visit}`;
const lastVisitKey = (profileId) => `feedvisit:${profileId}:last`;
const rankKey = (profileId, lists, order) =>
    `feedrank:${profileId}:${order}:${crypto.createHash('sha1').update(JSON.stringify([lists.connects, lists.blocked, lists.hidden])).digest('base64url').slice(0, 16)}`;

const lastRefresh = new Map();
const mayRefresh = (profileId) => {
    const now = Date.now();
    if (now - (lastRefresh.get(profileId) || 0) < REFRESH_MIN_MS) return false;
    if (lastRefresh.size > 20000) lastRefresh.clear();
    lastRefresh.set(profileId, now);
    return true;
};

/** Ranks everything on offer for one person: one "visit". */
const buildVisit = async ({ profile, lists, prefs }) => {
    const me = String(profile._id);
    const where = audienceWhere(me, lists);
    // Everyone is connected with the official account, so it says nothing about
    // who this person knows: it has its own place in the ranking.
    const official = await officialIds();
    const connects = lists.connects.map(String).filter((id) => !official.has(id));
    const circle = [...new Set([me, ...connects])].slice(0, CIRCLE_MAX);
    const from = (authors) => readPool({ AND: [where, { author: { in: authors } }] }, CIRCLE_POSTS);

    // The newest posts they may see, plus the newest from their own circle so
    // a busy public feed cannot push connects out.
    const [taste, fromAll, fromCircle] = await Promise.all([
        loadTaste(profile, prefs),
        readPool(where, PUBLIC_POSTS),
        from(circle),
    ]);
    const known = new Set(circle);
    const followed = [...taste.following].filter((id) => !known.has(id)).slice(0, CIRCLE_MAX);
    let rows = unique([...fromAll, ...fromCircle, ...(followed.length ? await from(followed) : [])]);
    let fallback = false;
    if (!rows.length) {
        // Nothing they may see from anyone they know: public posts only.
        rows = await readPool(publicWhere(lists), PUBLIC_POSTS);
        fallback = rows.length > 0;
    }

    const light = rows.map((row) => ({ id: String(row.id), authorId: row.author ? String(row.author) : '' }));
    const [facts, counts, signals] = await Promise.all([
        factsFor(rows),
        loadCounts(light.map((post) => post.id)),
        loadSignals({ profileId: me, posts: light, connects, taste }),
    ]);
    const posts = rows.map((row) => toCandidate(row, facts.get(String(row.id)), counts, official));

    const hidden = new Set([...prefs.hidden.keys(), ...signals.mine]);
    const viewer = {
        ...taste,
        ...signals,
        connects: new Set(connects),
        hidden,
        snoozed: new Set(prefs.snoozed.keys()),
    };
    const visit = crypto.randomBytes(9).toString('base64url');
    const ranked = prefs.order === 'recent' ? recentFeed(posts, viewer) : rankFeed(posts, viewer, { seed: visit });

    return {
        visit,
        order: prefs.order,
        ids: ranked.ids.slice(0, VISIT_POSTS),
        contexts: ranked.contexts,
        fallback,
        // No topic known for them yet, learned or picked: the apps offer the picker.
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
const FEED_POST_INCLUDE = {
    ...postInclude({
        author: FEED_AUTHOR,
        comments: commentInclude(FEED_COMMENT_AUTHOR),
        commentsExtra: { orderBy: { createdAt: 'desc' }, take: FEED_COMMENT_LIMIT },
    }),
    parentPostDoc: { select: { id: true, author: true, caption: true, photos: true, type: true, location: true, createdAt: true, parentPost: true } },
};

/**
 * Full posts for `ids`, in that order, each with `feedContext`. The audience
 * rules run again here: a post made private, or by someone blocked, since the
 * ranking was made is left out. So are deleted posts, and posts the person
 * hid or whose author they snoozed after this visit began. `open`: what this
 * person may open, for the originals of shared posts.
 */
const loadPage = async ({ ids, where, open, contexts, prefs }) => {
    if (!ids.length) return [];
    // The connect named on a card ("Karim reacted to this").
    const whoIds = [...new Set(ids.map((id) => contexts.get(id)?.who).filter(Boolean))];
    const [found, whoRows] = await Promise.all([
        prisma.post.findMany({ where: { AND: [{ id: { in: ids } }, where] }, include: FEED_POST_INCLUDE }),
        whoIds.length ? prisma.profile.findMany({ where: { id: { in: whoIds } }, select: { id: true, fullName: true } }) : [],
    ]);
    const byId = new Map((await hideClosedParents(found.map(shapePost), open)).map((row) => [String(row.id), row]));
    const whoNames = new Map(whoRows.map((row) => [String(row.id), row.fullName]));

    return ids
        .map((id) => byId.get(String(id)))
        .filter((post) => post && !prefs.hidden.has(String(post.id)) && !prefs.snoozed.has(String(post.author?._id || '')))
        .map((post) => {
            const context = contexts.get(post.id);
            const told = context && explain(context, { author: post.author?.fullName, who: whoNames.get(context.who) });
            return { ...post, feedContext: told || { reason: null, why: [] } };
        });
};

/**
 * One page of the home feed.
 *
 * `visit` is the id an earlier page returned; with it (or, for older apps
 * that do not send one, with the person's latest visit) later pages continue
 * the same order. `refresh` asks for a new ranking now (pull to refresh).
 */
const getFeedPage = async ({ profile, lists, page = 1, limit = 10, visit, refresh = false }) => {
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
    const posts = !ids.length ? [] : await cache.wrap(`feedpage:${me}:${current.visit}:${start}:${limit}`, PAGE_TTL_MS, PAGE_TAGS, async () =>
        loadPage({ ids, where, open: await visibleWhere(profile, lists), contexts: current.contexts, prefs }),
    );
    return {
        posts,
        hasMore: start + limit < current.ids.length,
        coldStart: current.coldStart,
        fallback: current.fallback,
        visit: current.visit,
        order: current.order,
    };
};

/**
 * Makes one person's next visit rank again: after they post, share, delete,
 * or change what they want to see. A visit already under way keeps its order,
 * so the page they are scrolling does not jump.
 */
const invalidateFeed = (profileId) => {
    const me = String(profileId);
    cache.removeByPrefix(`feedrank:${me}:`);
    // The video feed (services/feed/watchFeedService.js) ranks from the same taste.
    cache.removeByPrefix(`watchrank:${me}:`);
    forgetTaste(me);
};

module.exports = { getFeedPage, invalidateFeed, buildVisit, toCandidate, loadCounts, VISIT_POSTS };
