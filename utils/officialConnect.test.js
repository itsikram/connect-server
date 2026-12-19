// The official account is a connect of every profile, without a request, and
// being everyone's connect opens nothing up.
const test = require('node:test');
const assert = require('node:assert/strict');

const { prisma } = require('./db');
const { useDb } = require('../services/feed/testDb');
const { connectEveryone, connectNewProfile } = require('./officialConnect');
const { audienceLists } = require('../services/contentShape');
const relationships = require('../controllers/relationshipController');

const idOf = (n) => String(n).padStart(24, 'a');
const [OFFICIAL, RAHIM, KARIM, SALMA] = [0, 1, 2, 3].map(idOf);
const people = [
    { id: OFFICIAL, fullName: 'Connect', isOfficial: true },
    { id: RAHIM, fullName: 'Rahim', isOfficial: false },
    { id: KARIM, fullName: 'Karim', isOfficial: false },
    { id: SALMA, fullName: 'Salma', isOfficial: false },
];
const db = (data = {}) => useDb({ profiles: people, ...data });
const pairs = (tables) => tables.profileConnect.rows.map((row) => `${row.profile}>${row.connect}`).sort();
const both = (id) => [`${id}>${OFFICIAL}`, `${OFFICIAL}>${id}`];

const call = async (handler, me, body = {}, query = {}) => {
    const sent = [];
    const io = { to: (room) => ({ emit: (event, data) => sent.push({ room, event, data }) }) };
    const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(data) { this.body = data; return this; },
    };
    const req = { body, query, profile: { _id: me, id: me, fullName: 'Me' }, app: { get: () => io } };
    await handler(req, res, (error) => { throw error; });
    return { code: res.code, body: res.body, sent };
};

test('every profile gets the official account as a connect, both ways, once', async () => {
    const tables = db({ connects: [{ profile: RAHIM, connect: KARIM }, { profile: KARIM, connect: RAHIM }] });
    assert.equal(await connectEveryone(), 3);
    const expected = [`${RAHIM}>${KARIM}`, `${KARIM}>${RAHIM}`, ...both(RAHIM), ...both(KARIM), ...both(SALMA)].sort();
    assert.deepEqual(pairs(tables), expected);
    assert.equal(await connectEveryone(), 0);
    assert.deepEqual(pairs(tables), expected);
});

test('someone already connected by a request is kept, not doubled', async () => {
    const tables = db({ connects: [{ profile: RAHIM, connect: OFFICIAL }, { profile: OFFICIAL, connect: RAHIM }] });
    await connectEveryone();
    assert.deepEqual(pairs(tables), [...both(RAHIM), ...both(KARIM), ...both(SALMA)].sort());
});

test('a new profile is connected at sign-up, and a fault there is not fatal', async () => {
    const tables = db();
    await connectNewProfile(SALMA);
    assert.deepEqual(pairs(tables), both(SALMA).sort());

    const log = console.error;
    console.error = () => {};
    tables.profileConnect.createMany = async () => { throw new Error('database away'); };
    await connectNewProfile(RAHIM);
    console.error = log;
    assert.deepEqual(tables.officialConnect.rows.map((row) => row.id), [SALMA], 'the worker will try Rahim again');
});

test('a request that was waiting is settled', async () => {
    const tables = db({ requests: [{ profile: OFFICIAL, requester: RAHIM }, { profile: KARIM, requester: RAHIM }] });
    await connectEveryone();
    assert.deepEqual(tables.connectRequest.rows, [{ profile: KARIM, requester: RAHIM }]);
});

test('who blocked the official account is left apart', async () => {
    const tables = db({ blocks: [{ profile: RAHIM, blocked: OFFICIAL }] });
    assert.equal(await connectEveryone(), 2);
    assert.deepEqual(pairs(tables), [...both(KARIM), ...both(SALMA)].sort());
    const { code } = await call(relationships.postConnectReq, RAHIM, { profile: OFFICIAL });
    assert.equal(code, 403);
});

test('who disconnects stays disconnected; tapping Connect brings it back at once, with no request', async () => {
    const tables = db();
    await connectEveryone();
    await tables.profileConnect.deleteMany({ where: { OR: [{ profile: RAHIM }, { connect: RAHIM }] } });
    assert.equal(await connectEveryone(), 0);
    assert.equal(pairs(tables).some((pair) => pair.includes(RAHIM)), false);

    const { code, body, sent } = await call(relationships.postConnectReq, RAHIM, { profile: OFFICIAL });
    assert.equal(code, 200);
    assert.equal(body.alreadyConnect, true);
    assert.deepEqual(body.myProfile, { _id: RAHIM, connects: [OFFICIAL] });
    assert.deepEqual(tables.connectRequest.rows, []);
    assert.deepEqual(sent.map((item) => [item.room, item.event, item.data.status]), [[RAHIM, 'connectRelationshipUpdate', 'connects']]);
    both(RAHIM).forEach((pair) => assert.ok(pairs(tables).includes(pair)));
});

test('the list of everyone is not handed out', async () => {
    db();
    await connectEveryone();
    const theirs = await call(relationships.getProfileConnect, RAHIM, {}, { profile: OFFICIAL });
    assert.deepEqual(theirs.body, []);
    const lists = await audienceLists({ _id: OFFICIAL });
    assert.deepEqual(lists.connects, [], 'Connects-only posts are not shown to it either');
    assert.deepEqual((await audienceLists({ _id: RAHIM })).connects, [OFFICIAL]);
});

test('"Connects of connects" does not count the official account as a connect in common', async () => {
    const tables = db({
        connects: [{ profile: RAHIM, connect: KARIM }],
        settings: [{ id: 's1', profile: SALMA, postVisibility: 'fof', connectRequestVisibility: 'fof' }],
    });
    await connectEveryone();
    assert.deepEqual((await audienceLists({ _id: RAHIM })).hidden, [SALMA]);
    tables.profileConnect.rows.push({ profile: SALMA, connect: KARIM });
    assert.deepEqual((await audienceLists({ _id: RAHIM })).hidden, []);
});

test.after(() => prisma.$disconnect?.());
