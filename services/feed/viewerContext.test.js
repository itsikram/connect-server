const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTaste, placesOf, matchPlaces, isCloseRelation } = require('./viewerContext');
const { emptyPrefs, shapePrefs } = require('./feedbackStore');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const DAY = 86400000;
const posts = new Map([
    ['c1', { author: 'rahim', topics: ['sports'], hashtags: ['bpl'] }],
    ['c2', { author: 'rahim', topics: ['sports'], hashtags: [] }],
    ['f1', { author: 'karim', topics: ['food'], hashtags: [] }],
    ['n1', { author: 'news', topics: ['news'], hashtags: [] }],
    ['mine', { author: 'me', topics: ['travel'], hashtags: [] }],
]);
const taste = (fields) => buildTaste({ profileId: 'me', posts, prefs: emptyPrefs(), now: NOW, ...fields });
const react = (postId, type = 'like', daysAgo = 1) => ({ postId, kind: 'react', type, at: NOW - daysAgo * DAY });

test('nothing done yet: no interests, no history', () => {
    const fresh = taste({});
    assert.equal(fresh.hasHistory, false);
    assert.equal(fresh.interests.size, 0);
    assert.equal(fresh.authorPoints.size, 0);
});

test('reactions, comments and shares teach topics; more of them means more sure', () => {
    const few = taste({ events: [react('c1')] });
    const many = taste({ events: [react('c1', 'love'), react('c2', 'love'), { postId: 'c1', kind: 'comment', at: NOW }, { postId: 'f1', kind: 'share', at: NOW }] });
    assert.ok(few.interests.get('sports') > 0 && few.interests.get('sports') < 0.3);
    assert.ok(many.interests.get('sports') > 0.8);
    assert.ok(many.interests.get('food') > 0.3 && many.interests.get('food') < many.interests.get('sports'));
    assert.deepEqual(many.learned, ['sports', 'food']);
    assert.ok(many.hashtags.has('bpl'));
    assert.equal(many.hasHistory, true);
});

test('an old reaction counts for less than a new one', () => {
    const mixed = taste({ events: [react('c1', 'like', 200), react('f1', 'like', 1)] });
    assert.ok(mixed.interests.get('food') > mixed.interests.get('sports') * 5);
});

test('an angry reaction is not a wish for more', () => {
    const angry = taste({ events: [react('n1', 'angry'), react('f1', 'love')] });
    assert.ok(angry.interests.get('news') < angry.interests.get('food') / 3);
});

test('hiding a post turns its topic and author down; "show more" turns them up', () => {
    const prefs = shapePrefs([
        { kind: 'post', target: 'n1', value: -1, updatedAt: new Date(NOW) },
        { kind: 'post', target: 'f1', value: 1, updatedAt: new Date(NOW) },
    ], NOW);
    const events = [...prefs.liked].map(([postId, at]) => ({ postId, kind: 'liked', at }))
        .concat([...prefs.hidden].map(([postId, at]) => ({ postId, kind: 'hidden', at })));
    const told = taste({ events, prefs });
    assert.ok(told.interests.get('news') <= -0.4);
    assert.ok(told.interests.get('food') > 0.5);
    assert.ok(told.authorPoints.get('news') < 0);
    assert.ok(told.authorPoints.get('karim') >= 4);
});

test('picked topics beat learned ones, even a topic once hidden', () => {
    const prefs = { ...emptyPrefs(), topics: new Set(['news', 'science']) };
    const told = taste({ events: [{ postId: 'n1', kind: 'hidden', at: NOW }], prefs });
    assert.equal(told.interests.get('news'), 0.85);
    assert.equal(told.interests.get('science'), 0.85);
    assert.ok(told.picked.has('science'));
});

test('the profile itself hints at topics: bio, job title, degree', () => {
    const told = taste({ profile: { bio: 'Cricket lover', workPlaces: [{ name: 'Acme', designation: 'Software developer' }], schools: [] } });
    assert.equal(told.interests.get('sports'), 0.3);
    assert.equal(told.interests.get('technology'), 0.3);
    // The bio every new account starts with says nothing.
    assert.equal(taste({ profile: { bio: 'Hello World, I am a new User' } }).interests.size, 0);
});

test('what I post about counts as an interest, but not as closeness to myself', () => {
    const told = taste({ events: [{ postId: 'mine', kind: 'own', at: NOW }] });
    assert.ok(told.interests.get('travel') > 0);
    assert.equal(told.authorPoints.has('me'), false);
});

test('reactions, chats and people who react to me make an author close', () => {
    const told = taste({
        events: [react('c1'), react('c2'), { postId: 'c1', kind: 'comment', at: NOW }],
        messageCounts: new Map([['karim', 63]]),
        reciprocity: new Map([['sumi', 2], ['me', 9]]),
    });
    assert.ok(told.authorPoints.get('rahim') > 3.5);
    assert.equal(told.authorPoints.get('karim'), 3);
    assert.ok(Math.abs(told.authorPoints.get('sumi') - 0.6) < 1e-9);
    assert.equal(told.authorPoints.has('me'), false);
});

test('family, partners and best friends are close; a friend of my husband is not', () => {
    for (const type of ['mom', 'Spouse', 'Sibling', 'Best Friend', 'Fiance', 'Partner', 'মা', 'বোন']) assert.ok(isCloseRelation(type), type);
    for (const type of ['Friend', 'Colleague', 'Friend of my husband', '']) assert.ok(!isCloseRelation(type), type);
    const told = taste({ relationships: [
        { userA: 'me', userB: 'mom1', relationType: 'mom' },
        { userA: 'wife1', userB: 'me', relationType: 'Spouse' },
        { userA: 'me', userB: 'pal', relationType: 'Friend' },
    ] });
    assert.deepEqual([...told.close].sort(), ['mom1', 'wife1']);
});

test('same workplace, school or area is found whatever the spelling', () => {
    const mine = placesOf({ workPlaces: [{ name: 'Acme Ltd.' }], schools: [{ name: 'Dhaka College' }], presentAddress: 'House 4, Mirpur, Dhaka' });
    assert.deepEqual(matchPlaces(mine, placesOf({ workPlaces: [{ name: 'ACME  LTD' }] })), { work: true, school: false, area: false });
    assert.deepEqual(matchPlaces(mine, placesOf({ permanentAddress: 'Uttara, Dhaka, Bangladesh' })), { work: false, school: false, area: true });
    // "Bangladesh", "road" and house numbers say nothing about being neighbours.
    assert.equal(matchPlaces(mine, placesOf({ presentAddress: 'Road 4, Sylhet, Bangladesh' })), null);
    assert.equal(matchPlaces(placesOf({}), placesOf({})), null);
});

test('feed choices are read from their rows; a snooze that ran out is ignored', () => {
    const prefs = shapePrefs([
        { kind: 'author', target: 'loud', value: -1, expiresAt: new Date(NOW + DAY) },
        { kind: 'author', target: 'old', value: -1, expiresAt: new Date(NOW - DAY) },
        { kind: 'topic', target: 'sports', value: 1 },
        { kind: 'topic', target: 'not-a-topic', value: 1 },
        { kind: 'setting', target: 'order', value: 1 },
        { kind: 'post', target: 'p1', value: -1, createdAt: new Date(NOW) },
    ], NOW);
    assert.deepEqual([...prefs.snoozed.keys()], ['loud']);
    assert.deepEqual([...prefs.topics], ['sports']);
    assert.equal(prefs.order, 'recent');
    assert.ok(prefs.hidden.has('p1'));
    assert.equal(shapePrefs([], NOW).order, 'ranked');
});
