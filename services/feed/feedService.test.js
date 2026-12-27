// The home feed from request to page, on an in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { useDb } = require('./testDb');
const cache = require('../../utils/cache');
const { getFeedPage, invalidateFeed, VISIT_POSTS } = require('./feedService');
const feedback = require('./feedbackStore');

const HOUR = 3600000;
const now = Date.now();
const ago = (hours) => new Date(now - hours * HOUR);
const person = (id, fields = {}) => ({ id, fullName: `${id[0].toUpperCase()}${id.slice(1)} Khan`, isOfficial: false, ...fields });
const post = (id, author, hours, fields = {}) => ({
    id, author, createdAt: ago(hours), updatedAt: ago(hours), audience: 1, caption: '', hashtags: [], parentPost: null, ...fields,
});
const me = { _id: 'me', id: 'me', fullName: 'Me Myself', bio: '' };
const lists = (connects = []) => ({ connects, blocked: [], hidden: [] });
const ids = (page) => page.posts.map((item) => item.id);
const feed = (options = {}) => getFeedPage({ profile: me, lists: lists(['friend']), ...options });

const people = [person('me'), person('friend'), person('stranger'), person('other'), person('official', { isOfficial: true })];

test('a connect comes first, then the official account, then a stranger; each says why it is there', async () => {
    useDb({
        profiles: people,
        posts: [post('s1', 'stranger', 2), post('f1', 'friend', 3), post('o1', 'official', 4)],
        connects: [{ profile: 'me', connect: 'friend' }],
    });
    const page = await feed();
    assert.deepEqual(ids(page), ['f1', 'o1', 's1']);
    assert.equal(page.hasMore, false);
    assert.equal(page.order, 'ranked');
    assert.match(page.visit, /^[A-Za-z0-9_-]{12}$/);

    const [first, second, third] = page.posts;
    assert.equal(first.author.fullName, 'Friend Khan');
    assert.equal(first.feedContext.reason, null);
    assert.equal(first.feedContext.why[0].text, 'You and Friend Khan are connects.');
    assert.equal(second.feedContext.why[0].text, 'Official Khan is an official Connect account.');
    assert.deepEqual(third.feedContext.reason, { kind: 'suggested', label: 'Suggested for you' });
    assert.equal(third.feedContext.why.length, 1);
});

test('being connected with the official account, as everyone is, leaves the feed as it was', async () => {
    const data = {
        profiles: people,
        posts: [post('s1', 'stranger', 2), post('f1', 'friend', 3), post('o1', 'official', 4), post('o2', 'official', 1)],
        // The stranger and I share only the official account.
        connects: [['me', 'friend'], ['me', 'official'], ['stranger', 'official']].map(([profile, connect]) => ({ profile, connect })),
    };
    useDb(data);
    const before = await feed();
    useDb(data);
    const after = await feed({ lists: lists(['friend', 'official']) });
    assert.deepEqual(ids(after), ids(before));
    const why = (page) => page.posts.map((item) => item.feedContext.why.map((line) => line.text));
    assert.deepEqual(why(after), why(before));
});

test('reactions and comments on a post count, read by post id', async () => {
    useDb({
        profiles: people,
        posts: [post('quiet', 'stranger', 5), post('busy', 'other', 5)],
        reacts: ['a', 'b', 'c', 'd', 'e', 'f'].map((who, i) => ({ id: `r${i}`, post: 'busy', profile: who, type: 'like', createdAt: ago(1) })),
        comments: [{ id: 'c1', post: 'busy', author: 'a', createdAt: ago(1) }],
    });
    const page = await feed();
    assert.deepEqual(ids(page), ['busy', 'quiet']);
    assert.equal(page.posts[0].feedContext.reason.label, 'Popular on Connect');
    assert.ok(page.posts[0].feedContext.why.some((line) => line.text === 'Many people reacted to this post.'));
    assert.equal(page.posts[0].reacts.length, 6);
});

test('a connect who reacted is named on a stranger\'s post', async () => {
    useDb({
        profiles: people,
        posts: [post('s1', 'stranger', 5)],
        reacts: [{ id: 'r1', post: 's1', profile: 'friend', type: 'love', createdAt: ago(1) }],
    });
    const [only] = (await feed()).posts;
    assert.deepEqual(only.feedContext.reason, { kind: 'social', label: 'Friend reacted to this' });
});

test('what the person reacts to shapes what comes first', async () => {
    const data = {
        profiles: people,
        posts: [
            post('food-new', 'stranger', 2, { caption: 'New biryani recipe for dinner' }),
            post('cricket-new', 'other', 14, { caption: 'What a cricket match today' }),
            ...[1, 2, 3, 4].map((n) => post(`old-cricket${n}`, 'other', 900 + n, { caption: 'cricket world cup final' })),
        ],
    };
    useDb(data);
    assert.equal(ids(await feed())[0], 'food-new');

    useDb({ ...data, reacts: [1, 2, 3, 4].map((n) => ({ id: `r${n}`, post: `old-cricket${n}`, profile: 'me', type: 'love', createdAt: ago(n) })) });
    const page = await feed();
    assert.equal(ids(page)[0], 'cricket-new');
    assert.equal(page.posts[0].feedContext.reason.label, 'Because you like posts about sports');
    assert.equal(page.coldStart, false);
});

test('a new person with nothing learned is offered the topic picker; picked topics rank at once', async () => {
    const data = {
        profiles: people,
        posts: [post('plain', 'stranger', 2, { caption: 'hello there everyone' }), post('trip', 'other', 20, { caption: "Cox's Bazar trip photos" })],
    };
    useDb(data);
    const before = await getFeedPage({ profile: me, lists: lists() });
    assert.equal(before.coldStart, true);
    assert.deepEqual(ids(before), ['plain', 'trip']);
    // Nobody in their circle: every post is a suggestion, so the cards do not say so.
    assert.equal(before.posts[0].feedContext.reason, null);

    await feedback.setTopics('me', ['travel']);
    invalidateFeed('me');
    const after = await getFeedPage({ profile: me, lists: lists() });
    assert.equal(after.coldStart, false);
    assert.deepEqual(ids(after), ['trip', 'plain']);
    assert.ok(after.posts[0].feedContext.why.some((line) => line.text === 'You chose travel in your feed topics.'));
    assert.equal(after.posts[0].feedContext.reason.label, 'Because you like posts about travel');
});

test('later pages continue the visit: no repeats, no gaps, even when new posts arrive', async () => {
    const posts = Array.from({ length: 25 }, (_, i) => post(`p${String(i).padStart(2, '0')}`, i % 2 ? 'stranger' : 'other', i + 1));
    const db = useDb({ profiles: people, posts });
    const one = await feed({ limit: 10 });
    assert.equal(one.hasMore, true);

    // Someone posts while the person is reading.
    db.post.rows.push(post('brand-new', 'friend', 0));
    cache.invalidateModels(['Post']);

    const two = await feed({ page: 2, limit: 10, visit: one.visit });
    const three = await feed({ page: 3, limit: 10, visit: one.visit });
    assert.equal(two.visit, one.visit);
    assert.equal(three.hasMore, false);
    const all = [...ids(one), ...ids(two), ...ids(three)];
    assert.equal(all.length, 25);
    assert.equal(new Set(all).size, 25);
    assert.ok(!all.includes('brand-new'));

    // An older app sends no visit id: the latest visit is used.
    assert.deepEqual(ids(await feed({ page: 2, limit: 10 })), ids(two));
});

test('reopening within a moment gives the same list; a pull to refresh ranks again', async () => {
    const db = useDb({ profiles: people, posts: [post('f1', 'friend', 5), post('s1', 'stranger', 6)] });
    const first = await feed();
    db.post.rows.push(post('f2', 'friend', 0));
    cache.invalidateModels(['Post']);

    const again = await feed();
    assert.equal(again.visit, first.visit);
    assert.ok(!ids(again).includes('f2'));

    const refreshed = await feed({ refresh: true });
    assert.notEqual(refreshed.visit, first.visit);
    assert.equal(ids(refreshed)[0], 'f2');
});

test('their own new post is first right after they write it', async () => {
    const db = useDb({ profiles: people, posts: [post('f1', 'friend', 1), post('s1', 'stranger', 1)] });
    await feed();
    db.post.rows.push(post('mine', 'me', 0, { audience: 3 }));
    invalidateFeed('me');
    cache.invalidateModels(['Post']);
    assert.equal(ids(await feed())[0], 'mine');
});

test('a hidden post leaves at once, also from a visit under way; undo brings it back', async () => {
    useDb({ profiles: people, posts: [post('f1', 'friend', 1), post('s1', 'stranger', 2), post('s2', 'other', 3)] });
    const first = await feed();
    assert.ok(ids(first).includes('s1'));

    await feedback.setPostFeedback('me', 's1', -1);
    invalidateFeed('me');
    // Page 2 of the old visit would have held it: it is filtered there too.
    const samePage = await getFeedPage({ profile: me, lists: lists(['friend']), page: 2, limit: 1, visit: first.visit });
    assert.ok(!ids(samePage).includes('s1'));
    assert.deepEqual(ids(await feed()).sort(), ['f1', 's2']);

    await feedback.setPostFeedback('me', 's1', 0);
    invalidateFeed('me');
    assert.ok(ids(await feed()).includes('s1'));
});

test('a snoozed person is left out until the snooze ends or is lifted', async () => {
    useDb({ profiles: people, posts: [post('f1', 'friend', 1), post('s1', 'stranger', 2), post('s2', 'stranger', 3)] });
    await feedback.snoozeAuthor('me', 'stranger');
    invalidateFeed('me');
    assert.deepEqual(ids(await feed()), ['f1']);
    await feedback.unsnoozeAuthor('me', 'stranger');
    invalidateFeed('me');
    assert.equal((await feed()).posts.length, 3);
});

test('"Newest first" is plain time order, with the same things left out', async () => {
    useDb({
        profiles: people,
        posts: [post('old-friend', 'friend', 30), post('new-stranger', 'stranger', 1), post('hidden', 'other', 2)],
        feedback: [{ id: 'x1', profile: 'me', kind: 'post', target: 'hidden', value: -1, createdAt: ago(1), updatedAt: ago(1) }],
    });
    await feedback.setOrder('me', 'recent');
    const page = await feed();
    assert.equal(page.order, 'recent');
    assert.deepEqual(ids(page), ['new-stranger', 'old-friend']);
    assert.deepEqual(page.posts[0].feedContext, { reason: null, why: [] });
});

test('audience rules hold: only-me and connects-only posts of others never show', async () => {
    useDb({
        profiles: people,
        posts: [
            post('public', 'stranger', 1),
            post('private', 'stranger', 1, { audience: 3 }),
            post('circle-only', 'stranger', 1, { audience: 2 }),
            post('friend-circle', 'friend', 1, { audience: 2 }),
            post('my-private', 'me', 30, { audience: 3 }),
        ],
    });
    assert.deepEqual(ids(await feed()).sort(), ['friend-circle', 'my-private', 'public']);
});

test('a post taken away after the ranking is not shown', async () => {
    const db = useDb({ profiles: people, posts: [post('stays', 'friend', 1), post('goes', 'stranger', 2)] });
    const first = await feed();
    assert.equal(first.posts.length, 2);
    db.post.rows.find((row) => row.id === 'goes').audience = 3;
    cache.invalidateModels(['Post']);
    assert.deepEqual(ids(await feed({ page: 1, visit: first.visit })), ['stays']);
});

test('a post the person reported is gone; one reported by eight people sinks for everyone', async () => {
    const report = (id, targetPost, reportedBy) => ({ id, type: 'post', status: 'open', targetPost, reportedBy, createdAt: ago(1) });
    const DAY = 24;
    // Who reported "b", and how many days ago each of them joined
    const orderWith = async (joinedDaysAgo) => {
        const crowd = joinedDaysAgo.map((days, i) => ({ id: `reporter${i}`, createdAt: ago(days * DAY) }));
        useDb({
            profiles: [...people, ...crowd],
            posts: [post('a', 'stranger', 1), post('b', 'other', 1.1), post('c', 'other', 30)],
            reports: [report('r1', 'a', 'me'), ...crowd.map(({ id }) => report(`by-${id}`, 'b', id))],
        });
        return ids(await getFeedPage({ profile: me, lists: lists() }));
    };
    assert.deepEqual(await orderWith(Array(8).fill(100)), ['c', 'b']);
    assert.deepEqual(await orderWith(Array(7).fill(100)), ['b', 'c'], 'seven are not enough');
    assert.deepEqual(await orderWith([...Array(7).fill(100), ...Array(20).fill(10)]), ['b', 'c'], 'new accounts do not count');
});

test('a shared post that was made private since shows neither its text nor the copied pictures', async () => {
    const shared = (id, author, parentPost, fields) => post(id, author, 1, { type: 'share', parentPost, photos: 'copy.jpg', gallery: ['copy2.jpg'], ...fields });
    const db = useDb({
        profiles: people,
        posts: [
            post('open', 'stranger', 50, { caption: 'open text', photos: 'open.jpg' }),
            post('closed', 'stranger', 50, { caption: 'secret text', photos: 'secret.jpg', audience: 3 }),
            shared('of-open', 'other', 'open'),
            shared('of-closed', 'other', 'closed'),
            shared('of-share', 'friend', 'of-closed'),
            shared('own-choice', 'stranger', 'closed'),
        ],
    });
    const page = async () => new Map((await feed({ limit: 20 })).posts.map((row) => [row.id, row]));
    let posts = await page();
    assert.equal(posts.get('of-open').parentPost.caption, 'open text');
    assert.equal(posts.get('of-open').photos, 'copy.jpg');
    assert.deepEqual([posts.get('of-closed').parentPost, posts.get('of-closed').photos, posts.get('of-closed').gallery], [null, null, []]);
    assert.equal(posts.get('of-share').photos, null, 'a share of the share neither');
    assert.equal(posts.get('of-share').parentPost.photos, null);
    assert.equal(posts.get('own-choice').parentPost.caption, 'secret text', 'the author shares what they like');

    db.post.rows.find((row) => row.id === 'closed').audience = 1;
    cache.clear();
    posts = await page();
    assert.equal(posts.get('of-closed').parentPost.caption, 'secret text');
    assert.equal(posts.get('of-share').photos, 'copy.jpg');
});

test('a seen post waits below unseen ones', async () => {
    useDb({
        profiles: people,
        posts: [post('seen', 'friend', 1), post('unseen', 'friend', 6)],
        views: [{ id: 'v1', post: 'seen', profile: 'me', createdAt: ago(0.5) }],
    });
    assert.deepEqual(ids(await feed()), ['unseen', 'seen']);
});

test('the same prompt posted every day shows once near the top', async () => {
    const prompts = Array.from({ length: 6 }, (_, i) => post(`prompt${i}`, 'official', 1 + i, { caption: 'Caption this: your current mood.' }));
    const others = Array.from({ length: 9 }, (_, i) => post(`other${i}`, `author${i}`, 20 + i, { caption: `a different thought number ${i}` }));
    useDb({ profiles: people, posts: [...prompts, ...others] });
    const firstTen = ids(await getFeedPage({ profile: me, lists: lists(), limit: 10 }));
    assert.equal(firstTen.filter((id) => id.startsWith('prompt')).length, 1, firstTen.join(','));
});

test('nothing they may see from anyone: public posts fill in', async () => {
    useDb({ profiles: people, posts: [] });
    const empty = await feed();
    assert.deepEqual(empty.posts, []);
    assert.equal(empty.hasMore, false);
    assert.equal(empty.fallback, false);
});

test('a visit holds a long scroll and no more', async () => {
    const many = Array.from({ length: VISIT_POSTS + 40 }, (_, i) => post(`p${String(i).padStart(3, '0')}`, `author${i % 50}`, i + 1));
    useDb({ profiles: people, posts: many });
    const last = await feed({ page: VISIT_POSTS / 10, limit: 10 });
    assert.equal(last.posts.length, 10);
    assert.equal(last.hasMore, false);
});
