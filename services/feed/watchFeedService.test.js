// The video feed from request to page, on an in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { useDb } = require('./testDb');
const cache = require('../../utils/cache');
const { getWatchFeedPage, WATCH_WEIGHTS } = require('./watchFeedService');
const { getFeedPage, invalidateFeed } = require('./feedService');
const feedback = require('./feedbackStore');
const { recordViews, verdictOf, cleanView } = require('./watchViews');
const { hashtagsOf, sameKeys } = require('./watchFacts');

const HOUR = 3600000;
const now = Date.now();
const ago = (hours) => new Date(now - hours * HOUR);
const person = (id, fields = {}) => ({ id, fullName: `${id[0].toUpperCase()}${id.slice(1)} Khan`, isOfficial: false, ...fields });
const video = (id, author, hours, fields = {}) => ({
    id, author, createdAt: ago(hours), updatedAt: ago(hours), audience: 1, caption: '', videoUrl: `https://cdn.test/${id}.mp4`, ...fields,
});
const me = { _id: 'me', id: 'me', fullName: 'Me Myself', bio: '' };
const lists = (connects = []) => ({ connects, blocked: [], hidden: [] });
const ids = (page) => page.watches.map((item) => item.id);
const feed = (options = {}) => getWatchFeedPage({ profile: me, lists: lists(['friend']), ...options });
/** A new ranking now, as after the 45 seconds a ranking is kept. */
const again = (options) => {
    invalidateFeed('me');
    return feed(options);
};

const people = [person('me'), person('friend'), person('stranger'), person('other'), person('third'), person('official', { isOfficial: true })];

test('the marks of a video add up to one, and interest counts for the most', () => {
    const total = Object.values(WATCH_WEIGHTS).reduce((sum, weight) => sum + weight, 0);
    assert.ok(Math.abs(total - 1) < 1e-9);
    assert.equal(Math.max(...Object.values(WATCH_WEIGHTS)), WATCH_WEIGHTS.interest);
});

test('a page of videos comes with its visit id, and each video says why it is there', async () => {
    useDb({
        profiles: people,
        watches: [video('s1', 'stranger', 30), video('f1', 'friend', 3)],
        connects: [{ profile: 'me', connect: 'friend' }],
    });
    const page = await feed();
    assert.deepEqual(ids(page), ['f1', 's1']);
    assert.equal(page.hasMore, false);
    assert.equal(page.order, 'ranked');
    assert.match(page.visit, /^[A-Za-z0-9_-]{12}$/);

    const [first, second] = page.watches;
    assert.equal(first.videoUrl, 'https://cdn.test/f1.mp4');
    assert.equal(first.author.fullName, 'Friend Khan');
    assert.equal(first.feedContext.why[0].text, 'You and Friend Khan are connects.');
    assert.deepEqual(second.feedContext.reason, { kind: 'suggested', label: 'Suggested for you' });
    assert.match(second.feedContext.why[0].text, /^This is a public video\./);
});

test('videos a person reacts to shape what comes first, and the card says so', async () => {
    const data = {
        profiles: people,
        watches: [
            video('food-new', 'stranger', 2, { caption: 'New biryani recipe for dinner' }),
            video('cricket-new', 'other', 14, { caption: 'What a cricket match today' }),
            ...[1, 2, 3, 4].map((n) => video(`old-cricket${n}`, 'other', 900 + n, { caption: 'cricket world cup final' })),
        ],
    };
    useDb(data);
    assert.equal(ids(await feed())[0], 'food-new');

    useDb({ ...data, watchReacts: [1, 2, 3, 4].map((n) => ({ id: `r${n}`, watch: `old-cricket${n}`, profile: 'me', type: 'love', createdAt: ago(n) })) });
    const page = await feed();
    assert.equal(ids(page)[0], 'cricket-new');
    assert.equal(page.watches[0].feedContext.reason.label, 'Because you like videos about sports');
    assert.ok(page.watches[0].feedContext.why.some((line) => line.text === 'You like videos about sports.'));
    assert.equal(page.coldStart, false);
});

test('what a person likes in posts brings the same kind of video up, and the other way round', async () => {
    const posts = [1, 2, 3, 4].map((n) => ({
        id: `p${n}`, author: 'other', createdAt: ago(800 + n), updatedAt: ago(800 + n), audience: 1,
        caption: 'cricket world cup final', hashtags: [], parentPost: null,
    }));
    const watches = [
        video('food-new', 'stranger', 2, { caption: 'New biryani recipe for dinner' }),
        video('cricket-new', 'official', 14, { caption: 'What a cricket match today' }),
    ];
    useDb({ profiles: people, posts, watches, reacts: posts.map((row, n) => ({ id: `r${n}`, post: row.id, profile: 'me', type: 'love', createdAt: ago(n + 1) })) });
    assert.equal(ids(await feed())[0], 'cricket-new');

    // Now the liking comes from videos only, and the home feed follows it.
    const newPosts = [
        { ...posts[0], id: 'food-post', author: 'stranger', createdAt: ago(2), updatedAt: ago(2), caption: 'New biryani recipe for dinner' },
        { ...posts[0], id: 'cricket-post', author: 'official', createdAt: ago(14), updatedAt: ago(14), caption: 'What a cricket match today' },
    ];
    const oldVideos = [1, 2, 3, 4].map((n) => video(`old${n}`, 'other', 900 + n, { caption: 'cricket world cup final' }));
    useDb({
        profiles: people,
        posts: newPosts,
        watches: oldVideos,
        watchReacts: oldVideos.map((row, n) => ({ id: `w${n}`, watch: row.id, profile: 'me', type: 'love', createdAt: ago(n + 1) })),
    });
    const home = await getFeedPage({ profile: me, lists: lists(['friend']) });
    assert.equal(home.posts[0].id, 'cricket-post');
});

test('watching videos to the end teaches the feed; leaving them at once teaches it too', async () => {
    const old = (topic, caption) => [1, 2, 3, 4, 5, 6].map((n) => video(`${topic}${n}`, 'other', 900 + n, { caption }));
    const data = {
        profiles: people,
        watches: [
            video('food-new', 'stranger', 2, { caption: 'New biryani recipe for dinner' }),
            video('cricket-new', 'third', 14, { caption: 'What a cricket match today' }),
            ...old('cricket', 'cricket world cup final'),
            ...old('food', 'chicken curry recipe cooking'),
        ],
    };
    useDb(data);
    const before = ids(await feed());
    assert.ok(before.indexOf('food-new') < before.indexOf('cricket-new'));

    // Six cricket videos watched through, six cooking videos left in a second.
    await recordViews('me', [1, 2, 3, 4, 5, 6].map((n) => ({ watchId: `cricket${n}`, seconds: 40, percent: 95 })));
    await recordViews('me', [1, 2, 3, 4, 5, 6].map((n) => ({ watchId: `food${n}`, seconds: 1, percent: 2 })));
    const after = await again();
    const order = ids(after);
    assert.ok(order.indexOf('cricket-new') < order.indexOf('food-new'));
    assert.equal(after.watches[0].id, 'cricket-new');
    assert.equal(after.watches[0].feedContext.reason.label, 'Because you like videos about sports');
    assert.equal(after.coldStart, false);
});

test('a video already played is shown lower next time', async () => {
    const db = useDb({
        profiles: people,
        watches: [video('a', 'stranger', 2), video('b', 'other', 3), video('c', 'official', 30)],
    });
    assert.equal(ids(await feed())[0], 'a');

    await recordViews('me', [{ watchId: 'a', seconds: 8, percent: 40 }]);
    assert.equal(db.watchView.rows.length, 1);
    const after = ids(await again());
    assert.equal(after[0], 'b');
    assert.ok(after.includes('a'));
});

test('a video watched to the end sinks below unseen ones; one left half way sinks less', async () => {
    const reacts = (watch) => ['a', 'b', 'c', 'd', 'e', 'f'].map((who, i) => ({ id: `${watch}${i}`, watch, profile: who, type: 'love', createdAt: ago(1) }));
    const data = {
        profiles: people,
        watches: [video('hit', 'stranger', 3), video('half', 'other', 3.5), video('plain', 'third', 80)],
        watchReacts: [...reacts('hit'), ...reacts('half')],
    };
    useDb(data);
    assert.equal(ids(await feed()).indexOf('plain'), 2);

    await recordViews('me', [{ watchId: 'hit', seconds: 40, percent: 100 }, { watchId: 'half', seconds: 8, percent: 35 }]);
    assert.deepEqual(ids(await again()), ['half', 'plain', 'hit']);
});

test('a second short look never erases a full first watch', async () => {
    const db = useDb({ profiles: people, watches: [video('a', 'stranger', 2)] });
    assert.equal(await recordViews('me', [{ watchId: 'a', seconds: 50, percent: 100 }]), 1);
    // Nothing new for the feed to learn: still "watched".
    assert.equal(await recordViews('me', [{ watchId: 'a', seconds: 2, percent: 4 }]), 0);
    const [row] = db.watchView.rows;
    assert.deepEqual([row.seconds, row.percent, row.plays], [50, 100, 2]);

    // The same video twice in one report is one row with its best numbers.
    await recordViews('me', [{ watchId: 'b', seconds: 1, percent: 1 }, { watchId: 'b', seconds: 9, percent: 30 }]);
    const second = db.watchView.rows.find((item) => item.watch === 'b');
    assert.deepEqual([second.seconds, second.percent, second.plays], [9, 30, 1]);
});

test('what a view says: watched, skipped, or nothing', () => {
    assert.equal(verdictOf({ seconds: 5, percent: 80 }), 'watched');
    assert.equal(verdictOf({ seconds: 25, percent: 10 }), 'watched');
    assert.equal(verdictOf({ seconds: 1, percent: 3 }), 'skipped');
    assert.equal(verdictOf({ seconds: 8, percent: 30 }), null);
    // A two-second clip played to its end was watched, not skipped.
    assert.equal(verdictOf({ seconds: 2, percent: 100 }), 'watched');

    assert.deepEqual(cleanView({ watchId: 'a', seconds: '12.6', percent: 250 }), { watchId: 'a', seconds: 13, percent: 100 });
    assert.equal(cleanView({ watchId: 'a', seconds: 0, percent: 0 }), null);
    assert.equal(cleanView({ seconds: 5 }), null);
    assert.equal(cleanView('a'), null);
    assert.equal(cleanView({ watchId: 'a', seconds: -4, percent: 'x' }), null);
});

test('a hidden video and a snoozed author stay out, also on a visit already under way', async () => {
    useDb({
        profiles: people,
        watches: [video('s1', 'stranger', 2), video('o1', 'other', 3), video('f1', 'friend', 4)],
    });
    const first = await feed();
    assert.equal(ids(first).length, 3);

    await feedback.setWatchFeedback('me', 's1', -1);
    await feedback.snoozeAuthor('me', 'other');
    // The same visit, read again: the page leaves both out.
    const same = await feed({ page: 1, visit: first.visit });
    assert.deepEqual(ids(same), ['f1']);
    assert.deepEqual(ids(await again()), ['f1']);

    // "Show hidden" in Settings brings the video back; the snooze stays.
    assert.equal(await feedback.clearHidden('me'), 1);
    assert.deepEqual(ids(await again()).sort(), ['f1', 's1']);
});

test('"Show more like this" on a video brings its topic up', async () => {
    const data = {
        profiles: people,
        watches: [
            video('food-new', 'stranger', 2, { caption: 'New biryani recipe for dinner' }),
            video('trip-new', 'third', 14, { caption: "Cox's Bazar trip vlog" }),
            video('trip-old', 'other', 700, { caption: 'Sajek valley travel tour' }),
        ],
    };
    useDb(data);
    assert.equal(ids(await feed())[0], 'food-new');
    await feedback.setWatchFeedback('me', 'trip-old', 1);
    const page = await again();
    assert.equal(ids(page)[0], 'trip-new');
});

test('later pages continue the visit: no repeats, no gaps, even when new videos arrive', async () => {
    const watches = Array.from({ length: 25 }, (_, i) => video(`v${String(i).padStart(2, '0')}`, i % 2 ? 'stranger' : 'other', i + 1));
    const db = useDb({ profiles: people, watches });
    const one = await feed({ limit: 10 });
    assert.equal(one.hasMore, true);

    db.watch.rows.push(video('brand-new', 'friend', 0));
    cache.invalidateModels(['Watch']);

    const two = await feed({ page: 2, limit: 10, visit: one.visit });
    const three = await feed({ page: 3, limit: 10, visit: one.visit });
    assert.equal(two.visit, one.visit);
    assert.equal(three.hasMore, false);
    const all = [...ids(one), ...ids(two), ...ids(three)];
    assert.equal(all.length, 25);
    assert.equal(new Set(all).size, 25);
    assert.ok(!all.includes('brand-new'));
});

test('private videos of others and videos of blocked people are never offered', async () => {
    useDb({
        profiles: people,
        watches: [
            video('public', 'stranger', 2),
            video('only-them', 'stranger', 2, { audience: 3 }),
            video('connects-only', 'friend', 2, { audience: 2 }),
            video('strangers-circle', 'stranger', 2, { audience: 2 }),
            video('blocked', 'other', 2),
            video('my-private', 'me', 30, { audience: 3 }),
        ],
    });
    const page = await getWatchFeedPage({ profile: me, lists: { connects: ['friend'], blocked: ['other'], hidden: [] } });
    assert.deepEqual(ids(page).sort(), ['connects-only', 'my-private', 'public']);
});

test('"Newest first" in Settings applies to videos as well', async () => {
    useDb({
        profiles: people,
        watches: [video('old-friend', 'friend', 50), video('new-stranger', 'stranger', 1), video('mid', 'other', 20)],
    });
    assert.equal(ids(await feed())[0], 'old-friend');
    await feedback.setOrder('me', 'recent');
    const page = await again();
    assert.equal(page.order, 'recent');
    assert.deepEqual(ids(page), ['new-stranger', 'mid', 'old-friend']);
});

test('a connect who reacted to a stranger\'s video is named', async () => {
    useDb({
        profiles: people,
        watches: [video('s1', 'stranger', 5)],
        watchReacts: [{ id: 'r1', watch: 's1', profile: 'friend', type: 'love', createdAt: ago(1) }],
    });
    const [only] = (await feed()).watches;
    assert.deepEqual(only.feedContext.reason, { kind: 'social', label: 'Friend reacted to this' });
    assert.equal(only.reacts.length, 1);
});

test('the same video uploaded twice is shown once near the top', async () => {
    const filler = Array.from({ length: 6 }, (_, i) => video(`f${i}`, i % 2 ? 'stranger' : 'official', 20 + i));
    useDb({
        profiles: people,
        watches: [
            video('first', 'other', 1, { youtubeId: 'abc123', caption: 'Amazing goal compilation' }),
            video('again', 'friend', 1.2, { youtubeId: 'abc123', caption: 'Amazing goal compilation' }),
            ...filler,
        ],
    });
    const order = ids(await feed());
    assert.ok(Math.abs(order.indexOf('first') - order.indexOf('again')) > 1);
});

test('hashtags are read from the caption; the same words by one author are one thing', () => {
    assert.deepEqual(hashtagsOf({ caption: 'Day one #Travel #travel #CoxsBazar2025 #x' }), ['travel', 'coxsbazar2025']);
    assert.deepEqual(hashtagsOf({ caption: null }), []);
    assert.deepEqual(sameKeys({ id: 'a', author: 'x', caption: 'Hi' }), ['watch:a']);
    assert.deepEqual(sameKeys({ id: 'a', author: 'x', youtubeId: 'yt1', caption: 'A long enough caption!' }), [
        'watch:a', 'yt:yt1', 'x:a long enough caption',
    ]);
});

test('with no video from anyone they may see, the feed is empty and says so plainly', async () => {
    useDb({ profiles: people, watches: [] });
    const page = await feed();
    assert.deepEqual(page.watches, []);
    assert.equal(page.hasMore, false);
    assert.equal(page.fallback, false);
});
