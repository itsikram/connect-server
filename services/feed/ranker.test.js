const test = require('node:test');
const assert = require('node:assert/strict');
const { rankFeed, recentFeed, scorePost, contextOf, relationOf, WEIGHTS } = require('./ranker');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const HOUR = 3600000;

let nextId = 0;
const post = (fields = {}) => ({
    id: fields.id || `p${String((nextId += 1)).padStart(3, '0')}`,
    authorId: 'stranger',
    createdAt: NOW - 5 * HOUR,
    topics: [],
    hashtags: [],
    reacts: 0,
    comments: 0,
    shares: 0,
    isOfficial: false,
    flagged: false,
    ...fields,
});
const viewer = (fields = {}) => ({
    profileId: 'me',
    connects: new Set(),
    following: new Set(),
    close: new Set(),
    mutuals: new Map(),
    authorPoints: new Map(),
    interests: new Map(),
    hashtags: new Set(),
    picked: new Set(),
    profileMatch: new Map(),
    seen: new Set(),
    engaged: new Set(),
    social: new Map(),
    resurfaced: new Set(),
    reported: new Set(),
    hidden: new Set(),
    snoozed: new Set(),
    ...fields,
});
const order = (posts, who) => rankFeed(posts, who, { now: NOW }).ids;

test('the weights add up to one', () => {
    const total = Object.values(WEIGHTS).reduce((sum, weight) => sum + weight, 0);
    assert.ok(Math.abs(total - 1) < 1e-9);
});

test('a connect comes before a stranger, family before a connect', () => {
    const who = viewer({ connects: new Set(['friend', 'mom']), close: new Set(['mom']) });
    const ids = order([post({ id: 'stranger' }), post({ id: 'friend', authorId: 'friend' }), post({ id: 'mom', authorId: 'mom' })], who);
    assert.deepEqual(ids, ['mom', 'friend', 'stranger']);
    assert.equal(relationOf('mom', who), 'close');
});

test('someone the viewer reacts to and chats with a lot rises among connects', () => {
    const who = viewer({ connects: new Set(['a', 'b']), authorPoints: new Map([['b', 8]]) });
    assert.deepEqual(order([post({ id: 'a', authorId: 'a' }), post({ id: 'b', authorId: 'b' })], who), ['b', 'a']);
});

test('a topic the viewer likes lifts a stranger\'s post; a disliked one sinks it', () => {
    const posts = () => [post({ id: 'plain' }), post({ id: 'cricket', topics: ['sports'] })];
    assert.deepEqual(order(posts(), viewer({ interests: new Map([['sports', 0.9]]) })), ['cricket', 'plain']);
    assert.deepEqual(order(posts(), viewer({ interests: new Map([['sports', -1]]) })), ['plain', 'cricket']);
});

test('newer beats older, all else equal, and old posts keep their order', () => {
    const ids = order([
        post({ id: 'month', createdAt: NOW - 30 * 24 * HOUR }),
        post({ id: 'hour', createdAt: NOW - HOUR }),
        post({ id: 'year', createdAt: NOW - 365 * 24 * HOUR }),
        post({ id: 'day', createdAt: NOW - 24 * HOUR }),
    ], viewer());
    assert.deepEqual(ids, ['hour', 'day', 'month', 'year']);
});

test('a post people reacted to beats a quiet one of the same age', () => {
    assert.deepEqual(order([post({ id: 'quiet' }), post({ id: 'busy', reacts: 6, comments: 3 })], viewer()), ['busy', 'quiet']);
});

test('a post the viewer\'s connects reacted to beats one they did not', () => {
    const who = viewer({ social: new Map([['proof', { count: 2, who: 'friend', how: 'react' }]]) });
    assert.deepEqual(order([post({ id: 'none' }), post({ id: 'proof' })], who), ['proof', 'none']);
});

test('an author from the same workplace gets a small lift', () => {
    const who = viewer({ profileMatch: new Map([['colleague', { work: true, school: false, area: false }]]) });
    assert.deepEqual(order([post({ id: 'other' }), post({ id: 'work', authorId: 'colleague' })], who), ['work', 'other']);
});

test('a seen post drops below unseen ones, unless connects commented since', () => {
    const who = viewer({ connects: new Set(['a', 'b', 'c']), seen: new Set(['a1', 'c1']), resurfaced: new Set(['c1']) });
    const ids = order([
        post({ id: 'a1', authorId: 'a', createdAt: NOW - HOUR }),
        post({ id: 'b1', authorId: 'b', createdAt: NOW - 20 * HOUR }),
        post({ id: 'c1', authorId: 'c', createdAt: NOW - HOUR }),
    ], who);
    // The plainly seen post is last; the one connects brought back stays above it.
    assert.equal(ids[2], 'a1');
    assert.ok(ids.indexOf('c1') < ids.indexOf('a1'));
    const fresh = scorePost(post({ id: 'c1', authorId: 'c', createdAt: NOW - HOUR }), viewer({ connects: new Set(['c']) }), { now: NOW }).score;
    const back = scorePost(post({ id: 'c1', authorId: 'c', createdAt: NOW - HOUR }), who, { now: NOW }).score;
    assert.ok(back < fresh && back > fresh * 0.7);
});

test('hidden posts and snoozed authors are left out', () => {
    const who = viewer({ hidden: new Set(['gone']), snoozed: new Set(['quiet']) });
    const posts = [post({ id: 'gone' }), post({ id: 'muted', authorId: 'quiet' }), post({ id: 'kept' })];
    assert.deepEqual(order(posts, who), ['kept']);
    assert.deepEqual(recentFeed(posts, who).ids, ['kept']);
});

test('the viewer\'s own new post is on top; their old ones sink', () => {
    const who = viewer({ connects: new Set(['friend']) });
    const ids = order([
        post({ id: 'friend', authorId: 'friend', reacts: 9, createdAt: NOW - HOUR }),
        post({ id: 'mine-new', authorId: 'me', createdAt: NOW - 60000 }),
        post({ id: 'mine-old', authorId: 'me', createdAt: NOW - 72 * HOUR }),
        post({ id: 'stranger-old', createdAt: NOW - 72 * HOUR }),
    ], who);
    assert.equal(ids[0], 'mine-new');
    assert.equal(ids[ids.length - 1], 'mine-old');
});

test('flagged and widely reported posts are pushed down', () => {
    const flagged = scorePost(post({ flagged: true }), viewer(), { now: NOW }).score;
    const clean = scorePost(post(), viewer(), { now: NOW }).score;
    assert.ok(flagged < clean * 0.6);
    const reported = scorePost(post({ id: 'r' }), viewer({ reported: new Set(['r']) }), { now: NOW }).score;
    assert.ok(reported < clean * 0.4);
    // A connect's flagged post is left alone: the viewer chose to see them.
    const friend = viewer({ connects: new Set(['f']) });
    assert.equal(
        scorePost(post({ authorId: 'f', flagged: true }), friend, { now: NOW }).score,
        scorePost(post({ authorId: 'f' }), friend, { now: NOW }).score,
    );
});

test('one busy account cannot fill the screen', () => {
    // 40 fresh posts by the official account against 12 weaker posts by 12 people.
    const busy = Array.from({ length: 40 }, (_, i) => post({ authorId: 'official', isOfficial: true, reacts: 4, createdAt: NOW - (i + 1) * HOUR }));
    const others = Array.from({ length: 12 }, (_, i) => post({ authorId: `person${i}`, createdAt: NOW - (30 + i) * HOUR }));
    const { scored } = rankFeed([...busy, ...others], viewer(), { now: NOW });
    const firstTen = scored.slice(0, 10).map((item) => item.authorId);
    assert.ok(firstTen.filter((author) => author === 'official').length <= 4, firstTen.join(','));
    for (let i = 1; i < 10; i += 1) assert.ok(!(firstTen[i] === 'official' && firstTen[i - 1] === 'official'), 'back to back');
    // Nothing is lost: every post is still in the list once.
    assert.equal(new Set(scored.map((item) => item.id)).size, 52);
});

test('the same words from one author, or a post and its re-share, are not shown twice in a row of ten', () => {
    const prompts = Array.from({ length: 6 }, (_, i) => post({ id: `prompt${i}`, authorId: 'official', reacts: 5, same: [`post:prompt${i}`, 'official:caption this'], createdAt: NOW - (i + 1) * HOUR }));
    const others = Array.from({ length: 12 }, (_, i) => post({ id: `other${i}`, authorId: `p${i}`, createdAt: NOW - (40 + i) * HOUR }));
    const share = post({ id: 'reshare', authorId: 'sharer', reacts: 5, same: ['post:prompt0'], createdAt: NOW - HOUR });
    const firstTen = rankFeed([...prompts, ...others, share], viewer(), { now: NOW }).ids.slice(0, 10);
    assert.equal(firstTen.filter((id) => id.startsWith('prompt')).length, 1, firstTen.join(','));
    assert.ok(!(firstTen.includes('prompt0') && firstTen.includes('reshare')), firstTen.join(','));
});

test('the same input always gives the same order; a visit seed shuffles only near ties', () => {
    const posts = Array.from({ length: 30 }, (_, i) => post({ authorId: `a${i % 7}`, reacts: i % 5, createdAt: NOW - i * HOUR }));
    assert.deepEqual(order(posts, viewer()), order(posts, viewer()));
    const seeded = rankFeed(posts, viewer(), { now: NOW, seed: 'visit-1' }).ids;
    assert.deepEqual(seeded, rankFeed(posts, viewer(), { now: NOW, seed: 'visit-1' }).ids);
    assert.equal(seeded.length, 30);
});

test('newest first ignores everything but time', () => {
    const who = viewer({ connects: new Set(['friend']) });
    const ids = recentFeed([
        post({ id: 'old-friend', authorId: 'friend', reacts: 50, createdAt: NOW - 50 * HOUR }),
        post({ id: 'new-stranger', createdAt: NOW - HOUR }),
    ], who).ids;
    assert.deepEqual(ids, ['new-stranger', 'old-friend']);
});

test('a suggested post says why on its card; a connect\'s post does not', () => {
    const facts = (fields, who) => contextOf(scorePost(post(fields), who, { now: NOW }));
    const liked = viewer({ interests: new Map([['food', 0.9]]), picked: new Set(['food']) });
    const byTopic = facts({ topics: ['food'] }, liked);
    assert.equal(byTopic.headline, 'topic');
    assert.equal(byTopic.topic, 'food');
    assert.equal(byTopic.picked, true);
    assert.ok(byTopic.why.includes('topic'));

    const proof = facts({ id: 's', topics: ['food'] }, viewer({ ...liked, social: new Map([['s', { count: 1, who: 'x', how: 'comment' }]]) }));
    assert.equal(proof.headline, 'social');

    assert.equal(facts({ authorId: 'm' }, viewer({ mutuals: new Map([['m', 2]]) })).headline, 'know');
    assert.equal(facts({ reacts: 20 }, viewer()).headline, 'popular');
    assert.equal(facts({ createdAt: NOW - 90 * 24 * HOUR }, viewer()).headline, 'suggested');
    // Someone with no circle sees only suggestions: the plain labels are left off.
    const alone = (fields, who) => contextOf(scorePost(post(fields), who, { now: NOW }), { alone: true });
    assert.equal(alone({ reacts: 20 }, viewer()).headline, null);
    assert.equal(alone({}, viewer()).headline, null);
    assert.equal(alone({ topics: ['food'] }, liked).headline, 'topic');

    const connect = facts({ authorId: 'f' }, viewer({ connects: new Set(['f']) }));
    assert.equal(connect.headline, null);
    assert.equal(connect.why[0], 'relation');
});

test('five hundred posts rank quickly', () => {
    const posts = Array.from({ length: 500 }, (_, i) => post({ authorId: `a${i % 40}`, topics: [['sports', 'food', 'news'][i % 3]], reacts: i % 11, createdAt: NOW - i * HOUR }));
    const who = viewer({ interests: new Map([['sports', 0.8]]), connects: new Set(['a1', 'a2', 'a3']) });
    rankFeed(posts, who, { now: NOW });
    const started = performance.now();
    rankFeed(posts, who, { now: NOW });
    assert.ok(performance.now() - started < 400);
});
