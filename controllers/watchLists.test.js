// The lists of videos outside the video feed: the player's Connect playlist
// (GET /watch/related) and the video search (GET /watch/search). Both used to
// come newest first; they now come in the order of the person's video feed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { useDb } = require('../services/feed/testDb');
const feedback = require('../services/feed/feedbackStore');
const { invalidateFeed } = require('../services/feed/feedService');
const { recordViews } = require('../services/feed/watchViews');
const feedController = require('./feedController');
const controller = require('./watchController');

const reply = () => ({
    code: 200,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
});
const call = async (handler, { query = {}, profile } = {}) => {
    const res = reply();
    await handler({ body: {}, query, profile: profile || ME }, res, (error) => { throw error; });
    return res;
};

// Ids the server accepts (24 hex characters).
const id = (n) => n.toString(16).padStart(24, '0');
const [MY_ID, FRIEND, STRANGER, OTHER] = [1, 2, 3, 4].map(id);
const ME = { _id: MY_ID, id: MY_ID, fullName: 'Me Myself', bio: '', blockedUsers: [], blockedBy: [] };

const at = (hours) => new Date(Date.now() - hours * 3600000);
let made = 100;
const video = (author, hours, fields = {}) => ({
    id: id((made += 1)), author, createdAt: at(hours), updatedAt: at(hours), audience: 1, caption: '',
    videoUrl: 'https://cdn.test/video.mp4', ...fields,
});
const start = (watches, extra = {}) => useDb({
    profiles: [
        { id: MY_ID, fullName: 'Me Myself' },
        { id: FRIEND, fullName: 'Friend Khan', profilePic: 'f.jpg' },
        { id: STRANGER, fullName: 'Stranger Ali' },
        { id: OTHER, fullName: 'Other Roy' },
    ],
    connects: [{ profile: MY_ID, connect: FRIEND }],
    watches,
    ...extra,
});
const idsOf = (res) => res.body.map((item) => item.id);
const related = async (query = {}) => idsOf(await call(controller.getRelatedWatchs, { query }));
const search = async (q, query = {}) => idsOf(await call(controller.searchWatches, { query: { q, ...query } }));
const feed = async (query = {}) => (await call(feedController.getRankedWatches, { query })).body.watches.map((item) => item.id);
const newestFirst = (watches) => watches.slice().sort((a, b) => b.createdAt - a.createdAt).map((item) => item.id);

test('the player\'s playlist comes in the order of the video feed, not newest first', async () => {
    const watches = [
        video(STRANGER, 1, { caption: 'Morning walk' }),
        video(OTHER, 3, { caption: 'New phone' }),
        video(FRIEND, 40, { caption: 'Cricket match' }),
        video(STRANGER, 60, { caption: 'Cooking rice' }),
        video(FRIEND, 90, { caption: 'Village fair' }),
    ];
    start(watches);
    const playlist = await related();
    assert.deepEqual(playlist, await feed());
    assert.notDeepEqual(playlist, newestFirst(watches));
    // A connect's older video stands above a stranger's new one, as in the feed.
    assert.equal(playlist[0], watches[2].id);
});

test('each video of the playlist keeps the fields the player reads', async () => {
    start([video(FRIEND, 2, { caption: 'Cricket match', thumbnail: 'https://cdn.test/t.jpg' })]);
    const [first] = (await call(controller.getRelatedWatchs)).body;
    assert.equal(first.caption, 'Cricket match');
    assert.equal(first.videoUrl, 'https://cdn.test/video.mp4');
    assert.equal(first.thumbnail, 'https://cdn.test/t.jpg');
    assert.equal(first.author.fullName, 'Friend Khan');
    assert.deepEqual(first.comments, []);
});

test('the playlist is as long as asked for, never longer', async () => {
    start(Array.from({ length: 30 }, (_, i) => video(i % 2 ? FRIEND : STRANGER, i + 1)));
    assert.equal((await related()).length, 24);
    assert.equal((await related({ limit: '5' })).length, 5);
    assert.equal((await related({ limit: '500' })).length, 30);
    assert.deepEqual(await related({ limit: '5' }), (await feed()).slice(0, 5));
});

test('a video the feed leaves out still reaches the playlist, after the ranked ones', async () => {
    // My own "connects only" video: the feed does not offer it to me, the list of
    // everything I may see does.
    const mine = video(MY_ID, 1, { audience: 2 });
    const theirs = video(FRIEND, 20);
    start([mine, theirs]);
    assert.deepEqual(await feed(), [theirs.id]);
    assert.deepEqual(await related(), [theirs.id, mine.id]);
});

test('a hidden video and a snoozed author stay out of the playlist', async () => {
    const hidden = video(FRIEND, 2);
    const snoozed = video(STRANGER, 3);
    const kept = video(OTHER, 4);
    start([hidden, snoozed, kept]);
    assert.equal((await related()).length, 3);
    await feedback.setWatchFeedback(MY_ID, hidden.id, -1);
    await feedback.snoozeAuthor(MY_ID, STRANGER);
    invalidateFeed(MY_ID);
    assert.deepEqual(await related(), [kept.id]);
});

test('private videos of others and videos of blocked people never reach the playlist or a search', async () => {
    const open = video(STRANGER, 2, { caption: 'cricket open' });
    const onlyThem = video(STRANGER, 2, { caption: 'cricket private', audience: 3 });
    const theirCircle = video(STRANGER, 2, { caption: 'cricket circle', audience: 2 });
    const blocked = video(OTHER, 2, { caption: 'cricket blocked' });
    start([open, onlyThem, theirCircle, blocked], { blocks: [{ profile: MY_ID, blocked: OTHER }] });
    const profile = { ...ME, blockedUsers: [{ blocked: OTHER }] };
    assert.deepEqual(idsOf(await call(controller.getRelatedWatchs, { profile })), [open.id]);
    assert.deepEqual(idsOf(await call(controller.searchWatches, { profile, query: { q: 'cricket' } })), [open.id]);
});

test('"Newest first" in Settings applies to the playlist and to a search', async () => {
    const watches = [video(FRIEND, 50, { caption: 'song one' }), video(STRANGER, 1, { caption: 'song two' }), video(OTHER, 20, { caption: 'song three' })];
    start(watches);
    assert.equal((await related())[0], watches[0].id);
    await feedback.setOrder(MY_ID, 'recent');
    invalidateFeed(MY_ID);
    assert.deepEqual(await related(), newestFirst(watches));
    assert.deepEqual(await search('song'), newestFirst(watches));
});

test('should the ranking fail, the playlist and a search are served newest first', async (t) => {
    const watches = [video(FRIEND, 50, { caption: 'song one' }), video(STRANGER, 1, { caption: 'song two' })];
    const tables = start(watches);
    // Only the ranking counts reactions this way.
    tables.watchReact.groupBy = async () => { throw new Error('database away'); };
    t.mock.method(console, 'error', () => {});
    assert.deepEqual(await related(), newestFirst(watches));
    assert.deepEqual(await search('song'), newestFirst(watches));
});

test('a search returns what matches, in the order of the feed', async () => {
    const watches = [
        video(STRANGER, 1, { caption: 'Cricket highlights today' }),
        video(FRIEND, 40, { caption: 'My cricket practice' }),
        video(OTHER, 2, { caption: 'Cooking rice' }),
        video(STRANGER, 70, { caption: 'Old cricket final' }),
    ];
    start(watches);
    const found = await search('cricket');
    assert.deepEqual(found.slice().sort(), [watches[0].id, watches[1].id, watches[3].id].sort());
    // The connect's video first, though the stranger's is newer.
    assert.equal(found[0], watches[1].id);
    assert.notDeepEqual(found, newestFirst([watches[0], watches[1], watches[3]]));
    // The same search gives the same order.
    assert.deepEqual(await search('cricket'), found);
    assert.deepEqual(await search('CRICKET'), found);
});

test('a search finds videos by the name of their author', async () => {
    const watches = [video(FRIEND, 5, { caption: 'One' }), video(STRANGER, 1, { caption: 'Two' }), video(FRIEND, 30, { caption: 'Three' })];
    start(watches);
    assert.deepEqual((await search('friend')).sort(), [watches[0].id, watches[2].id].sort());
});

test('a video already watched is not pushed down in a search for it', async () => {
    const watched = video(FRIEND, 10, { caption: 'Wedding song' });
    const unseen = video(STRANGER, 10, { caption: 'Wedding dance' });
    start([watched, unseen]);
    assert.equal((await search('wedding'))[0], watched.id);
    await recordViews(MY_ID, [{ watchId: watched.id, seconds: 120, percent: 100 }]);
    invalidateFeed(MY_ID);
    // In the feed it sinks below the unseen one; someone searching for it finds it first.
    assert.equal((await feed({ refresh: '1' }))[0], unseen.id);
    assert.equal((await search('wedding'))[0], watched.id);
});

test('a video hidden from the feed, or by a snoozed author, can still be searched for', async () => {
    const hidden = video(FRIEND, 2, { caption: 'Boat race one' });
    const snoozed = video(STRANGER, 3, { caption: 'Boat race two' });
    start([hidden, snoozed]);
    await feedback.setWatchFeedback(MY_ID, hidden.id, -1);
    await feedback.snoozeAuthor(MY_ID, STRANGER);
    invalidateFeed(MY_ID);
    assert.deepEqual(await feed({ refresh: '1' }), []);
    assert.deepEqual((await search('boat race')).sort(), [hidden.id, snoozed.id].sort());
});

test('a search with nothing to look for, or nothing found, answers with an empty list', async () => {
    start([video(FRIEND, 5, { caption: 'One' })]);
    assert.deepEqual(await search(''), []);
    assert.deepEqual(await search('zebra'), []);
});

test('a search returns no more than asked for', async () => {
    start(Array.from({ length: 40 }, (_, i) => video(i % 2 ? FRIEND : STRANGER, i + 1, { caption: `song ${i}` })));
    assert.equal((await search('song')).length, 10);
    assert.equal((await search('song', { limit: '3' })).length, 3);
    assert.equal((await search('song', { limit: '500' })).length, 30);
});
