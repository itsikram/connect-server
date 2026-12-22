// The feed's endpoints: what the apps may ask for and what is refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const { useDb } = require('../services/feed/testDb');
const controller = require('./feedController');

const reply = () => ({
    code: 200,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
});
const call = async (handler, { body = {}, query = {}, profile } = {}) => {
    const res = reply();
    await handler({ body, query, profile: profile || ME }, res, (error) => { throw error; });
    return res;
};

// Ids the server accepts (24 hex characters).
const id = (n) => n.toString(16).padStart(24, '0');
const [MY_ID, FRIEND, STRANGER, P_FRIEND, P_STRANGER, P_PRIVATE, P_MINE, P_OTHER] = [1, 2, 3, 11, 12, 13, 14, 15].map(id);
const ME = { _id: MY_ID, id: MY_ID, fullName: 'Me Myself', connects: [{ connect: FRIEND }], blockedUsers: [] };

const at = (hours) => new Date(Date.now() - hours * 3600000);
const post = (postId, author, fields = {}) => ({
    id: postId, author, createdAt: at(2), updatedAt: at(2), audience: 1, caption: '', hashtags: [], parentPost: null, ...fields,
});
const start = (extra = {}) => useDb({
    profiles: [
        { id: MY_ID, fullName: 'Me Myself' },
        { id: FRIEND, fullName: 'Friend Khan', profilePic: 'f.jpg' },
        { id: STRANGER, fullName: 'Stranger Ali' },
    ],
    posts: [
        post(P_FRIEND, FRIEND, { caption: 'Cricket match tonight' }),
        post(P_STRANGER, STRANGER),
        post(P_OTHER, STRANGER, { createdAt: at(30), updatedAt: at(30) }),
        post(P_PRIVATE, STRANGER, { audience: 3 }),
        post(P_MINE, MY_ID),
    ],
    ...extra,
});
const feedIds = async (query = {}) => (await call(controller.getRankedPosts, { query })).body.posts.map((item) => item.id);

test('GET /feed/posts returns a page with its visit id', async () => {
    start();
    const res = await call(controller.getRankedPosts, { query: { page: '1', limit: '2' } });
    assert.equal(res.body.posts.length, 2);
    assert.equal(res.body.hasMore, true);
    assert.equal(typeof res.body.visit, 'string');
    assert.ok('feedContext' in res.body.posts[0]);

    // Odd numbers from an app are brought into range, and a made-up visit id is ignored.
    const odd = await call(controller.getRankedPosts, { query: { page: '-3', limit: '9999', visit: '../../etc' } });
    assert.equal(odd.body.posts.length, 4);
});

test('"Hide" takes the post out of the feed; "Undo" brings it back', async () => {
    const db = start();
    const hidden = await call(controller.postFeedback, { body: { postId: P_STRANGER, action: 'hide' } });
    assert.deepEqual(hidden.body, { ok: true, action: 'hide', postId: P_STRANGER });
    assert.ok(!(await feedIds()).includes(P_STRANGER));
    assert.equal(db.feedFeedback.rows[0].value, -1);

    await call(controller.postFeedback, { body: { postId: P_STRANGER, action: 'undo' } });
    assert.ok((await feedIds()).includes(P_STRANGER));
    assert.equal(db.feedFeedback.rows.length, 0);
});

test('"Show more like this" is kept and teaches the topic', async () => {
    const db = start();
    const res = await call(controller.postFeedback, { body: { postId: P_FRIEND, action: 'more' } });
    assert.equal(res.code, 200);
    assert.equal(db.feedFeedback.rows[0].value, 1);
    const prefs = await call(controller.getPreferences);
    assert.deepEqual(prefs.body.learned, [{ key: 'sports', label: 'Sports' }]);
});

test('"Snooze" mutes the author for 30 days and can be lifted', async () => {
    start();
    const res = await call(controller.postFeedback, { body: { postId: P_STRANGER, action: 'snooze' } });
    assert.equal(res.body.name, 'Stranger Ali');
    assert.equal(res.body.authorId, STRANGER);
    const days = (new Date(res.body.until) - Date.now()) / 86400000;
    assert.ok(days > 29.9 && days < 30.1);
    assert.deepEqual((await feedIds()).sort(), [P_FRIEND, P_MINE].sort());

    const prefs = await call(controller.getPreferences);
    assert.equal(prefs.body.snoozed.length, 1);
    assert.equal(prefs.body.snoozed[0].fullName, 'Stranger Ali');

    await call(controller.postFeedback, { body: { action: 'unsnooze', authorId: STRANGER } });
    assert.ok((await feedIds()).includes(P_STRANGER));
    assert.equal((await call(controller.getPreferences)).body.snoozed.length, 0);
});

test('feedback is refused for an unknown action, a hidden post and the person\'s own post', async () => {
    const db = start();
    const tried = async (body) => (await call(controller.postFeedback, { body })).code;
    assert.equal(await tried({ postId: P_STRANGER, action: 'delete' }), 400);
    assert.equal(await tried({ postId: P_STRANGER }), 400);
    assert.equal(await tried({ postId: 'not-an-id', action: 'hide' }), 404);
    assert.equal(await tried({ postId: P_PRIVATE, action: 'hide' }), 404);
    assert.equal(await tried({ postId: P_PRIVATE, action: 'snooze' }), 404);
    assert.equal(await tried({ postId: P_MINE, action: 'hide' }), 400);
    assert.equal(await tried({ postId: P_MINE, action: 'snooze' }), 400);
    assert.equal(await tried({ action: 'undo' }), 400);
    assert.equal(await tried({ action: 'unsnooze', authorId: 'x' }), 400);
    assert.equal(db.feedFeedback.rows.length, 0);
});

test('feed preferences: order, picked topics, hidden posts reset', async () => {
    start();
    const first = (await call(controller.getPreferences)).body;
    assert.equal(first.order, 'ranked');
    assert.deepEqual(first.picked, []);
    assert.ok(first.topics.length >= 20 && first.topics.every((topic) => topic.key && topic.label));
    assert.equal(first.hiddenCount, 0);

    const saved = (await call(controller.updatePreferences, { body: { order: 'recent', topics: ['sports', 'food', 'made-up', 'sports'] } })).body;
    assert.equal(saved.order, 'recent');
    assert.deepEqual(saved.picked.sort(), ['food', 'sports']);
    assert.equal((await call(controller.getRankedPosts)).body.order, 'recent');

    // Leaving a part out leaves it as it was.
    const kept = (await call(controller.updatePreferences, { body: { order: 'ranked' } })).body;
    assert.deepEqual(kept.picked.sort(), ['food', 'sports']);
    assert.deepEqual((await call(controller.updatePreferences, { body: { topics: [] } })).body.picked, []);

    await call(controller.postFeedback, { body: { postId: P_STRANGER, action: 'hide' } });
    assert.equal((await call(controller.getPreferences)).body.hiddenCount, 1);
    assert.equal((await call(controller.updatePreferences, { body: { showHidden: true } })).body.hiddenCount, 0);
    assert.ok((await feedIds()).includes(P_STRANGER));
});

test('a wrong order or topic list is refused, nothing saved', async () => {
    const db = start();
    assert.equal((await call(controller.updatePreferences, { body: { order: 'random' } })).code, 400);
    assert.equal((await call(controller.updatePreferences, { body: { topics: 'sports' } })).code, 400);
    assert.equal(db.feedFeedback.rows.length, 0);
});

test('POST /feed/seen counts posts that stayed on screen, once, and only visible ones of others', async () => {
    const db = start();
    const seen = async (postIds) => (await call(controller.markSeen, { body: { postIds } })).body;
    assert.deepEqual(await seen([P_FRIEND, P_STRANGER, P_PRIVATE, P_MINE, 'junk', P_FRIEND]), { ok: true, seen: 2 });
    assert.deepEqual(db.postViewer.rows.map((row) => row.post).sort(), [P_FRIEND, P_STRANGER].sort());
    assert.ok(db.postViewer.rows.every((row) => row.profile === MY_ID));
    // Sent again by a slow connection: nothing is counted twice.
    assert.deepEqual(await seen([P_FRIEND]), { ok: true, seen: 0 });
    assert.deepEqual(await seen([]), { ok: true, seen: 0 });
    assert.deepEqual(await seen('nonsense'), { ok: true, seen: 0 });
    assert.equal(db.postViewer.rows.length, 2);
});

test('a seen post moves down on the next visit', async () => {
    start();
    const before = await feedIds();
    assert.ok(before.indexOf(P_STRANGER) < before.indexOf(P_OTHER));
    await call(controller.markSeen, { body: { postIds: [P_STRANGER] } });
    const after = await feedIds({ refresh: '1' });
    assert.ok(after.indexOf(P_STRANGER) > after.indexOf(P_OTHER), after.join(','));
});

test('a fault in the ranking still gives people the plain feed', async () => {
    start();
    const feedService = require('../services/feed/feedService');
    const recommendations = require('../services/recommendationService');
    const real = { getFeedPage: feedService.getFeedPage, getRecommendations: recommendations.getRecommendations, error: console.error };
    const logged = [];
    let asked;
    feedService.getFeedPage = async () => { throw new Error('ranking broke'); };
    recommendations.getRecommendations = async (args) => {
        asked = args;
        return { items: [{ id: P_FRIEND }, { id: P_STRANGER }], hasMore: true, coldStart: true, fallbackUsed: false };
    };
    console.error = (...args) => logged.push(args);
    try {
        const res = await call(controller.getRankedPosts, { query: { page: '2', limit: '2' } });
        assert.equal(res.code, 200);
        assert.deepEqual(res.body.posts.map((item) => item.id), [P_FRIEND, P_STRANGER]);
        assert.equal(res.body.hasMore, true);
        assert.equal(res.body.fallback, true);
        // No topics prompt and no visit id: the apps page it the plain way.
        assert.equal(res.body.coldStart, false);
        assert.equal(res.body.visit, undefined);
        assert.equal(asked.kind, 'post');
        assert.equal(asked.page, 2);
        assert.equal(asked.limit, 2);

        // The fault is logged once, not once per request.
        await call(controller.getRankedPosts, {});
        assert.equal(logged.length, 1);
        assert.match(String(logged[0][0]), /personal ranking failed/);
    } finally {
        Object.assign(feedService, { getFeedPage: real.getFeedPage });
        Object.assign(recommendations, { getRecommendations: real.getRecommendations });
        console.error = real.error;
    }

    // With the ranking working again, the personal feed is back.
    const res = await call(controller.getRankedPosts, {});
    assert.equal(typeof res.body.visit, 'string');
});

// ───────────────────────────── The video feed ─────────────────────────────

const feedService = require('../services/feed/feedService');
const watchFeedService = require('../services/feed/watchFeedService');
const recommendations = require('../services/recommendationService');

const [W_FRIEND, W_STRANGER, W_OTHER, W_PRIVATE, W_MINE] = [21, 22, 23, 24, 25].map(id);
const watch = (watchId, author, fields = {}) => ({
    id: watchId, author, createdAt: at(2), updatedAt: at(2), audience: 1, caption: '', videoUrl: `https://cdn.test/${watchId}.mp4`, ...fields,
});
const startVideos = (extra = {}) => start({
    watches: [
        watch(W_FRIEND, FRIEND, { caption: 'Cricket match highlights' }),
        watch(W_STRANGER, STRANGER),
        watch(W_OTHER, STRANGER, { createdAt: at(30), updatedAt: at(30) }),
        watch(W_PRIVATE, STRANGER, { audience: 3 }),
        watch(W_MINE, MY_ID),
    ],
    ...extra,
});
const videoIds = async (query = {}) => (await call(controller.getRankedWatches, { query })).body.watches.map((item) => item.id);

test('GET /feed/watches returns a ranked page with its visit id', async () => {
    startVideos();
    const res = await call(controller.getRankedWatches, { query: { page: '1', limit: '2' } });
    assert.equal(res.body.watches.length, 2);
    assert.equal(res.body.hasMore, true);
    assert.equal(typeof res.body.visit, 'string');
    assert.equal(res.body.order, 'ranked');
    assert.ok('feedContext' in res.body.watches[0]);
    assert.ok(res.body.watches[0].videoUrl);

    const next = await call(controller.getRankedWatches, { query: { page: '2', limit: '2', visit: res.body.visit } });
    assert.equal(next.body.visit, res.body.visit);
    const all = [...res.body.watches, ...next.body.watches].map((item) => item.id);
    assert.deepEqual(all.slice().sort(), [W_FRIEND, W_STRANGER, W_OTHER, W_MINE].sort());
});

test('"Hide" takes a video out of the video feed; "Undo" brings it back; posts are left alone', async () => {
    const db = startVideos();
    const hidden = await call(controller.postFeedback, { body: { watchId: W_STRANGER, action: 'hide' } });
    assert.deepEqual(hidden.body, { ok: true, action: 'hide', watchId: W_STRANGER });
    assert.ok(!(await videoIds()).includes(W_STRANGER));
    assert.deepEqual([db.feedFeedback.rows[0].kind, db.feedFeedback.rows[0].value], ['watch', -1]);
    assert.ok((await feedIds()).includes(P_STRANGER));
    assert.equal((await call(controller.getPreferences)).body.hiddenCount, 1);

    await call(controller.postFeedback, { body: { watchId: W_STRANGER, action: 'undo' } });
    assert.ok((await videoIds()).includes(W_STRANGER));
    assert.equal(db.feedFeedback.rows.length, 0);
});

test('"Show hidden" in Settings brings hidden videos back with hidden posts', async () => {
    const db = startVideos();
    await call(controller.postFeedback, { body: { watchId: W_STRANGER, action: 'hide' } });
    await call(controller.postFeedback, { body: { postId: P_STRANGER, action: 'hide' } });
    assert.equal((await call(controller.getPreferences)).body.hiddenCount, 2);
    const res = await call(controller.updatePreferences, { body: { showHidden: true } });
    assert.equal(res.body.hiddenCount, 0);
    assert.equal(db.feedFeedback.rows.length, 0);
    assert.ok((await videoIds()).includes(W_STRANGER));
});

test('snoozing the author of a video keeps their videos and their posts away', async () => {
    startVideos();
    const res = await call(controller.postFeedback, { body: { watchId: W_STRANGER, action: 'snooze' } });
    assert.equal(res.body.authorId, STRANGER);
    assert.deepEqual((await videoIds()).sort(), [W_FRIEND, W_MINE].sort());
    assert.deepEqual((await feedIds()).sort(), [P_FRIEND, P_MINE].sort());
});

test('video feedback is refused for a video they may not see and for their own', async () => {
    const db = startVideos();
    const tried = async (body) => (await call(controller.postFeedback, { body })).code;
    assert.equal(await tried({ watchId: W_PRIVATE, action: 'hide' }), 404);
    assert.equal(await tried({ watchId: 'not-an-id', action: 'more' }), 404);
    assert.equal(await tried({ watchId: W_MINE, action: 'hide' }), 400);
    assert.equal(await tried({ watchId: 'x', action: 'undo' }), 400);
    // A post id is not a video.
    assert.equal(await tried({ watchId: P_STRANGER, action: 'hide' }), 404);
    assert.equal(db.feedFeedback.rows.length, 0);
});

test('POST /feed/watch-seen keeps watch time for visible videos of others only', async () => {
    const db = startVideos();
    const res = await call(controller.markWatchSeen, {
        body: {
            views: [
                { watchId: W_STRANGER, seconds: 31.4, percent: 88 },
                { watchId: W_STRANGER, seconds: 2, percent: 5 },
                { watchId: W_PRIVATE, seconds: 30, percent: 90 },
                { watchId: W_MINE, seconds: 30, percent: 90 },
                { watchId: 'nope', seconds: 30, percent: 90 },
                { watchId: W_FRIEND, seconds: 0, percent: 0 },
                'junk',
            ],
        },
    });
    assert.deepEqual(res.body, { ok: true, seen: 1 });
    assert.equal(db.watchView.rows.length, 1);
    const [row] = db.watchView.rows;
    assert.deepEqual([row.watch, row.profile, row.seconds, row.percent], [W_STRANGER, MY_ID, 31, 88]);

    assert.deepEqual((await call(controller.markWatchSeen, { body: {} })).body, { ok: true, seen: 0 });
    assert.deepEqual((await call(controller.markWatchSeen, { body: { views: 'all' } })).body, { ok: true, seen: 0 });
});

test('a played video moves down on the next visit to the video feed', async () => {
    startVideos();
    const before = await videoIds({ refresh: '1' });
    const top = before.find((item) => item !== W_MINE);
    await call(controller.markWatchSeen, { body: { views: [{ watchId: top, seconds: 12, percent: 45 }] } });
    feedService.invalidateFeed(MY_ID);
    const after = await videoIds();
    assert.ok(after.indexOf(top) > before.indexOf(top));
});

test('a fault in the video ranking still gives people the plain video feed', async () => {
    startVideos();
    const real = { page: watchFeedService.getWatchFeedPage, plain: recommendations.getRecommendations, error: console.error };
    let asked;
    console.error = () => {};
    watchFeedService.getWatchFeedPage = async () => { throw new Error('ranking is down'); };
    recommendations.getRecommendations = async (args) => {
        asked = args;
        return { items: [{ id: W_FRIEND }, { id: W_STRANGER }], hasMore: false, coldStart: true, fallbackUsed: false };
    };
    try {
        const res = await call(controller.getRankedWatches, { query: { page: '2', limit: '5' } });
        assert.equal(res.code, 200);
        assert.deepEqual(res.body.watches.map((item) => item.id), [W_FRIEND, W_STRANGER]);
        assert.equal(res.body.fallback, true);
        assert.equal(res.body.visit, undefined);
        assert.deepEqual([asked.kind, asked.page, asked.limit], ['watch', 2, 5]);
    } finally {
        watchFeedService.getWatchFeedPage = real.page;
        recommendations.getRecommendations = real.plain;
        console.error = real.error;
    }
    assert.equal((await call(controller.getRankedWatches, { query: {} })).body.fallback, false);
});
