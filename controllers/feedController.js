const { prisma, isValidId } = require('../utils/db');
const recommendations = require('../services/recommendationService');
const { audienceLists, audienceWhere, publicWhere, visibleWhere, hideClosedParents } = require('../services/contentShape');
const feedService = require('../services/feed/feedService');
const watchFeedService = require('../services/feed/watchFeedService');
const feedback = require('../services/feed/feedbackStore');
const watchViews = require('../services/feed/watchViews');
const { loadTaste, forgetTaste } = require('../services/feed/viewerContext');
const { topicList, topicLabel } = require('../services/feed/topics');
const { withoutOfficial } = require('../utils/officialConnect');

// Whole numbers only: every page is kept in memory for a moment under its number
const pageOf = (query) => Math.min(Math.max(parseInt(query.page, 10) || 1, 1), 100000);
const limitOf = (query) => Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 40);
const visitOf = (query) => {
    const visit = typeof query.visit === 'string' ? query.visit : '';
    return /^[A-Za-z0-9_-]{6,24}$/.test(visit) ? visit : undefined;
};

// The feed as it was before personal ranking. Served when the ranking fails,
// so a fault there never leaves people with an empty home screen.
const plainFeedPage = async (req, lists) => {
    const result = await recommendations.getRecommendations({
        profileId: req.profile._id,
        kind: 'post',
        page: pageOf(req.query),
        limit: limitOf(req.query),
        filter: audienceWhere(req.profile._id, lists),
        fallbackFilter: publicWhere(lists),
        context: { profileId: req.profile._id, connects: await withoutOfficial(lists.connects) },
    });
    const posts = await hideClosedParents(result.items, await visibleWhere(req.profile, lists));
    return { posts, hasMore: result.hasMore, coldStart: false, fallback: true };
};

// At most one log line a minute, however many requests fail.
let rankingFailureLoggedAt = 0;
const logRankingFailure = (error) => {
    if (Date.now() - rankingFailureLoggedAt < 60000) return;
    rankingFailureLoggedAt = Date.now();
    console.error('[feed] personal ranking failed, serving the plain feed:', error);
};

/** GET /feed/posts: one page of the home feed (services/feed/feedService.js). */
exports.getRankedPosts = async (req, res, next) => {
    try {
        const lists = await audienceLists(req.profile);
        let result;
        try {
            result = await feedService.getFeedPage({
                profile: req.profile,
                lists,
                page: pageOf(req.query),
                limit: limitOf(req.query),
                visit: visitOf(req.query),
                refresh: req.query.refresh === '1',
            });
        } catch (error) {
            logRankingFailure(error);
            result = await plainFeedPage(req, lists);
        }
        return res.json(result);
    } catch (error) { return next(error); }
};

// The video feed as it was before personal ranking, for when the ranking fails.
const plainWatchPage = async (req, lists) => {
    const result = await recommendations.getRecommendations({
        profileId: req.profile._id,
        kind: 'watch',
        page: pageOf(req.query),
        limit: limitOf(req.query),
        filter: audienceWhere(req.profile._id, lists),
        fallbackFilter: publicWhere(lists),
        context: { profileId: req.profile._id, connects: await withoutOfficial(lists.connects) },
    });
    return { watches: result.items, hasMore: result.hasMore, coldStart: false, fallback: true };
};

/** GET /feed/watches: one page of the video feed (services/feed/watchFeedService.js). */
exports.getRankedWatches = async (req, res, next) => {
    try {
        // Fresh lists from the database, as the old Profile.findById re-read did.
        const lists = await audienceLists({ _id: req.profile._id });
        let result;
        try {
            result = await watchFeedService.getWatchFeedPage({
                profile: req.profile,
                lists,
                page: pageOf(req.query),
                limit: limitOf(req.query),
                visit: visitOf(req.query),
                refresh: req.query.refresh === '1',
            });
        } catch (error) {
            logRankingFailure(error);
            result = await plainWatchPage(req, lists);
        }
        return res.json(result);
    } catch (error) { return next(error); }
};

// A post or video the person may see (their own cannot be hidden or boosted).
const findVisible = async (model, profile, id) => {
    if (!isValidId(id)) return null;
    const lists = await audienceLists(profile);
    return model.findFirst({
        where: { AND: [{ id: String(id) }, audienceWhere(profile._id, lists)] },
        select: { id: true, author: true },
    });
};

const POST_ACTIONS = { more: 1, hide: -1, undo: 0 };

/**
 * POST /feed/feedback { postId, action }, or { watchId, action } for a video
 *   more    show more posts like this one
 *   hide    take this post out of the feed and show fewer like it
 *   undo    forget either of the two
 *   snooze  no posts from its author for 30 days
 *   unsnooze
 */
exports.postFeedback = async (req, res, next) => {
    try {
        const me = String(req.profile._id);
        const action = String(req.body?.action || '');
        const isSnooze = action === 'snooze' || action === 'unsnooze';
        if (!isSnooze && !Object.hasOwn(POST_ACTIONS, action)) {
            return res.status(400).json({ message: 'Unknown feed action' });
        }

        // A video in the video feed, when `watchId` is sent; a post otherwise.
        const watchId = req.body?.watchId;
        const isWatch = watchId !== undefined && watchId !== null && watchId !== '';
        const targetId = isWatch ? watchId : req.body?.postId;
        const setFeedback = isWatch ? feedback.setWatchFeedback : feedback.setPostFeedback;

        // Undoing needs no visible post: the post or person may be gone by now.
        if (action === 'undo') {
            if (!isValidId(targetId)) return res.status(400).json({ message: isWatch ? 'Video is required' : 'Post is required' });
            await setFeedback(me, targetId, 0);
            feedService.invalidateFeed(me);
            return res.json({ ok: true, action });
        }
        if (action === 'unsnooze') {
            if (!isValidId(req.body?.authorId)) return res.status(400).json({ message: 'Person is required' });
            await feedback.unsnoozeAuthor(me, req.body.authorId);
            feedService.invalidateFeed(me);
            return res.json({ ok: true, action });
        }

        const post = await findVisible(isWatch ? prisma.watch : prisma.post, req.profile, targetId);
        if (!post) return res.status(404).json({ message: isWatch ? 'Video not found' : 'Post not found' });
        const authorId = post.author ? String(post.author) : '';
        if (authorId === me) return res.status(400).json({ message: isWatch ? 'This is your own video' : 'This is your own post' });

        if (action === 'snooze') {
            const author = authorId && (await prisma.profile.findUnique({ where: { id: authorId }, select: { id: true, fullName: true } }));
            if (!author) return res.status(404).json({ message: 'Person not found' });
            const until = await feedback.snoozeAuthor(me, authorId);
            feedService.invalidateFeed(me);
            return res.json({ ok: true, action, authorId, name: author.fullName || '', until });
        }

        await setFeedback(me, post.id, POST_ACTIONS[action]);
        feedService.invalidateFeed(me);
        return res.json({ ok: true, action, [isWatch ? 'watchId' : 'postId']: post.id });
    } catch (error) { return next(error); }
};

const MAX_LEARNED = 6;

const describePreferences = async (profile) => {
    const me = String(profile._id);
    const prefs = await feedback.loadPrefs(me);
    const taste = await loadTaste(profile, prefs);
    const snoozedIds = [...prefs.snoozed.keys()];
    const people = snoozedIds.length
        ? await prisma.profile.findMany({ where: { id: { in: snoozedIds } }, select: { id: true, fullName: true, profilePic: true } })
        : [];
    return {
        order: prefs.order,
        topics: topicList(),
        picked: [...prefs.topics],
        // What the feed worked out by itself, shown so nothing is a mystery.
        learned: taste.learned
            .filter((key) => !prefs.topics.has(key))
            .slice(0, MAX_LEARNED)
            .map((key) => ({ key, label: topicLabel(key) })),
        snoozed: people.map((person) => ({
            _id: person.id,
            fullName: person.fullName || 'Someone',
            profilePic: person.profilePic || '',
            until: prefs.snoozed.get(String(person.id)),
        })),
        // Hidden posts and hidden videos together: "Show hidden" brings both back.
        hiddenCount: prefs.hidden.size + prefs.watchHidden.size,
    };
};

/** GET /feed/preferences: everything the "Feed" page in Settings shows. */
exports.getPreferences = async (req, res, next) => {
    try {
        return res.json(await describePreferences(req.profile));
    } catch (error) { return next(error); }
};

/**
 * POST /feed/preferences { order?, topics?, showHidden? }
 * Any part may be left out; returns the same body as GET.
 */
exports.updatePreferences = async (req, res, next) => {
    try {
        const me = String(req.profile._id);
        const { order, topics, showHidden } = req.body || {};
        if (order !== undefined && order !== 'ranked' && order !== 'recent') {
            return res.status(400).json({ message: 'Unknown feed order' });
        }
        if (topics !== undefined && !Array.isArray(topics)) {
            return res.status(400).json({ message: 'Topics must be a list' });
        }
        if (order !== undefined) await feedback.setOrder(me, order);
        if (topics !== undefined) await feedback.setTopics(me, topics.slice(0, 50));
        if (showHidden === true) await feedback.clearHidden(me);
        feedService.invalidateFeed(me);
        return res.json(await describePreferences(req.profile));
    } catch (error) { return next(error); }
};

const MAX_SEEN = 50;

/**
 * POST /feed/seen { postIds }: posts that stayed on the person's screen.
 * They count as views (as the "viewPost" socket event does), and the feed
 * shows a seen post lower next time.
 */
exports.markSeen = async (req, res, next) => {
    try {
        const me = String(req.profile._id);
        const ids = [...new Set((Array.isArray(req.body?.postIds) ? req.body.postIds : []).filter(isValidId).map(String))].slice(0, MAX_SEEN);
        if (!ids.length) return res.json({ ok: true, seen: 0 });
        const lists = await audienceLists(req.profile);
        // Only posts they may see, and never their own.
        const visible = await prisma.post.findMany({
            where: { AND: [{ id: { in: ids } }, { OR: [{ author: null }, { author: { not: me } }] }, audienceWhere(me, lists)] },
            select: { id: true },
        });
        if (!visible.length) return res.json({ ok: true, seen: 0 });
        const { count } = await prisma.postViewer.createMany({
            data: visible.map((post) => ({ post: post.id, profile: me })),
            skipDuplicates: true,
        });
        return res.json({ ok: true, seen: count });
    } catch (error) { return next(error); }
};

/**
 * POST /feed/watch-seen { views: [{ watchId, seconds, percent }] }: how long
 * the person played each video, and how far through they got. The video feed
 * shows a played video lower next time, and learns from what is watched to
 * the end or left at once (services/feed/watchViews.js).
 */
exports.markWatchSeen = async (req, res, next) => {
    try {
        const me = String(req.profile._id);
        const views = (Array.isArray(req.body?.views) ? req.body.views : [])
            .slice(0, MAX_SEEN)
            .map(watchViews.cleanView)
            .filter((view) => view && isValidId(view.watchId));
        if (!views.length) return res.json({ ok: true, seen: 0 });
        const lists = await audienceLists(req.profile);
        // Only videos they may see, and never their own.
        const visible = await prisma.watch.findMany({
            where: {
                AND: [
                    { id: { in: [...new Set(views.map((view) => view.watchId))] } },
                    { OR: [{ author: null }, { author: { not: me } }] },
                    audienceWhere(me, lists),
                ],
            },
            select: { id: true },
        });
        const allowed = new Set(visible.map((watch) => String(watch.id)));
        const kept = views.filter((view) => allowed.has(view.watchId));
        if (!kept.length) return res.json({ ok: true, seen: 0 });
        const changed = await watchViews.recordViews(me, kept);
        // What they watch is part of their taste: the next ranking reads it anew.
        if (changed) forgetTaste(me);
        return res.json({ ok: true, seen: new Set(kept.map((view) => view.watchId)).size });
    } catch (error) { return next(error); }
};
