// People nearby over HTTP: the real routes, store and engine; database, auth
// and socket server stubbed. Run: node --test Routes/nearbyRoutes.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const stub = (relPath, exports) => {
    const resolved = require.resolve(path.join(__dirname, relPath));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

// The two tables, as the SQL in utils/nearbyStore.js uses them.
const prefs = new Map();
const seen = new Set();
const sql = [];
// a <-> b are connects; c sent d a request; e blocked a.
const CONNECTS = [{ profile: 'a', connect: 'b' }, { profile: 'b', connect: 'a' }];
const REQUESTS = [{ profile: 'd', requester: 'c' }];
const BLOCKS = [{ profile: 'e', blocked: 'a' }];
const either = (rows, where, left, right) =>
    rows.filter((row) => where.OR.some((w) => (w[left] && row[left] === w[left]) || (w[right] && row[right] === w[right])));

const prisma = {
    $executeRawUnsafe: async (query, ...args) => {
        sql.push(query);
        if (query.includes('INSERT INTO `nearbyprefs`')) prefs.set(args[0], args[1]);
        if (query.includes('INSERT IGNORE INTO `nearbyseen`')) seen.add(`${args[0]}:${args[1]}`);
        return 1;
    },
    $queryRawUnsafe: async (query, ...args) => {
        if (query.includes('FROM `nearbyprefs`')) return prefs.has(args[0]) ? [{ mode: prefs.get(args[0]) }] : [];
        if (query.includes('FROM `nearbyseen`')) {
            return [...seen].filter((pair) => pair.startsWith(`${args[0]}:`)).map((pair) => ({ seen: pair.split(':')[1] }));
        }
        return [];
    },
    profileConnect: {
        findMany: async ({ where }) => (where.OR ? either(CONNECTS, where, 'profile', 'connect') : CONNECTS.filter((row) => row.profile === where.profile)),
        count: async () => 0,
    },
    connectRequest: { findMany: async ({ where }) => either(REQUESTS, where, 'profile', 'requester') },
    block: { findMany: async ({ where }) => either(BLOCKS, where, 'profile', 'blocked') },
    profile: {
        findUnique: async ({ where }) => ({
            id: where.id,
            fullName: `User ${where.id}`,
            username: where.id,
            profilePic: `${where.id}.png`,
            bio: 'Hello',
            isVerified: false,
            isOfficial: where.id === 'official',
            // Never to be sent to anyone:
            lastLocation: { latitude: 1, longitude: 2 },
        }),
    },
};
stub('../utils/db', { prisma });
// The cache would keep answers between tests; pass straight through.
stub('../utils/cache', { wrap: async (key, ttl, tags, load) => load(), invalidateModels: () => {} });
// Token "x" is profile x.
stub('../middlewares/isAuth', (req, res, next) => {
    if (!req.headers.authorization) return res.status(401).json({ message: 'Authentication token is required' });
    req.profile = { id: req.headers.authorization, _id: req.headers.authorization };
    return next();
});

const nearbyRoutes = require('./nearbyRoutes');

const emitted = [];
const online = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
const io = {
    sockets: { adapter: { rooms: { get: (room) => (online.has(room) ? new Set(['socket']) : undefined) } } },
    to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }),
};

let url;
let server;
test.before(async () => {
    const app = express();
    app.use(express.json());
    app.set('io', io);
    app.use('/api/nearby', nearbyRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    url = `http://127.0.0.1:${server.address().port}/api/nearby`;
});
test.after(() => server.close());

const call = async (who, method, route, body) => {
    const res = await fetch(`${url}${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...(who ? { authorization: who } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
};
const spot = (metresNorth) => ({ lat: 23.8103 + metresNorth / 111320, lon: 90.4125, acc: 15 });

test('every route needs a signed-in person', async () => {
    assert.equal((await call(null, 'GET', '')).status, 401);
    assert.equal((await call(null, 'POST', '/here', spot(0))).status, 401);
    assert.equal((await call(null, 'POST', '/seen', { profileId: 'a' })).status, 401);
    assert.equal((await call(null, 'POST', '/mode', { mode: 'on' })).status, 401);
});

test('nobody is in until they say yes', async () => {
    assert.deepEqual((await call('f', 'GET', '')).body, { mode: 'ask' });
    const reply = await call('f', 'POST', '/here', spot(0));
    assert.deepEqual(reply.body, { mode: 'ask', person: null });
});

test('only on or off can be saved', async () => {
    assert.equal((await call('f', 'POST', '/mode', { mode: 'maybe' })).status, 400);
    assert.deepEqual((await call('f', 'POST', '/mode', { mode: 'on' })).body, { mode: 'on' });
    assert.deepEqual((await call('f', 'GET', '')).body, { mode: 'on' });
});

test('two strangers who both said yes are told about each other, without any position', async () => {
    await call('g', 'POST', '/mode', { mode: 'on' });
    emitted.length = 0;
    assert.equal((await call('f', 'POST', '/here', spot(0))).body.person, null);
    const reply = await call('g', 'POST', '/here', spot(80));
    assert.deepEqual(reply.body.person, {
        _id: 'f',
        fullName: 'User f',
        username: 'f',
        profilePic: 'f.png',
        bio: 'Hello',
        isVerified: false,
        mutualConnects: 0,
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].room, 'f');
    assert.equal(emitted[0].event, 'nearby:person');
    assert.equal(emitted[0].payload.person._id, 'g');
    const sent = JSON.stringify([reply.body, emitted]);
    assert.equal(/lat|lon|23\.81|90\.41|distance/i.test(sent), false);
});

test('positions never reach the database', () => {
    const text = sql.join('\n');
    assert.equal(/23\.81|90\.41|latitude|lastLocation/i.test(text), false);
});

test('a confirmed popup is not shown again', async () => {
    assert.equal((await call('g', 'POST', '/seen', {})).status, 400);
    assert.deepEqual((await call('g', 'POST', '/seen', { profileId: 'f' })).body, { ok: true });
    assert.ok(seen.has('g:f'));
    assert.equal((await call('g', 'POST', '/here', spot(80))).body.person, null);
});

test('connects, people with a request and blocked people are left out', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) await call(id, 'POST', '/mode', { mode: 'on' });
    // Far from f and g.
    const away = (metres) => ({ lat: 24.9 + metres / 111320, lon: 91.87, acc: 15 });
    emitted.length = 0;
    await call('a', 'POST', '/here', away(0));
    assert.equal((await call('b', 'POST', '/here', away(10))).body.person, null, 'connect');
    assert.equal((await call('e', 'POST', '/here', away(20))).body.person._id, 'b', 'e blocked a, but not b');
    assert.equal(emitted.some((e) => e.room === 'a'), false, 'a hears of neither b nor e');
    await call('c', 'POST', '/mode', { mode: 'on' });
    const here = away(200000);
    await call('d', 'POST', '/here', here);
    assert.equal((await call('c', 'POST', '/here', here)).body.person, null, 'request pending');
});

test('turning it off takes the person off the map', async () => {
    const here = { lat: 21.4272, lon: 92.0058, acc: 15 };
    await call('a', 'POST', '/here', here);
    await call('a', 'POST', '/mode', { mode: 'off' });
    assert.deepEqual((await call('f', 'POST', '/here', here)).body, { mode: 'on', person: null });
});

test('leaving takes the person off the map', async () => {
    const here = { lat: 25.7439, lon: 89.2752, acc: 15 };
    await call('c', 'POST', '/here', here);
    assert.deepEqual((await call('c', 'POST', '/leave', {})).body, { ok: true });
    assert.equal((await call('f', 'POST', '/here', here)).body.person, null);
});
