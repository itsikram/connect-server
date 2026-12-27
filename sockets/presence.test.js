// Who learns when somebody is online: real Socket.IO server and clients, the
// database stubbed. Run: node --test sockets/presence.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');

const stub = (relPath, exports) => {
    const resolved = require.resolve(path.join(__dirname, relPath));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const idOf = (tag) => tag.repeat(12);
const connects = new Map(); // profile -> ids
const blocks = []; // { profile, blocked }
let blocksReadable = true;
let lookups = 0;
stub('../config/prisma', { isMySQLReady: () => true });
stub('../utils/db', {
    isValidId: (id) => /^[0-9a-f]{24}$/.test(String(id)),
    prisma: {
        profile: { findMany: async () => { lookups += 1; return []; }, updateMany: async () => ({ count: 1 }) },
        user: { updateMany: async () => ({ count: 1 }) },
        profileConnect: { findMany: async ({ where }) => (connects.get(where.profile) || []).map((connect) => ({ connect })) },
        block: {
            findMany: async ({ where }) => {
                if (!blocksReadable) throw new Error('no database');
                const [{ profile }, { blocked }] = where.OR;
                return blocks.filter((row) => row.profile === profile || row.blocked === blocked);
            },
        },
    },
});
const presence = require('./presence');

let io;
let url;
const clients = [];
test.before(async () => {
    const server = http.createServer();
    io = new Server(server);
    io.on('connection', (socket) => {
        const profile = socket.handshake.query.profile || null;
        if (profile) socket.join(profile);
        presence.attachSocket(io, socket, profile);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    url = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
    clients.forEach((client) => client.close());
    io.close();
});

const connect = async (profile) => {
    const socket = connectClient(url, { query: profile ? { profile } : {}, transports: ['websocket'], forceNew: true });
    clients.push(socket);
    socket.updates = [];
    socket.on('presence_update', (update) => socket.updates.push(update));
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    return socket;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ask = (socket, payload) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 1500);
    socket.emit('presence:subscribe', payload, (answer) => { clearTimeout(timer); resolve(answer); });
});
const changesOf = (socket, id) => socket.updates.filter((update) => update.profileId === id).map((update) => update.isActive);
/** Offline for the others a second after the app went to the background, then back. */
const goAwayAndBack = async (socket) => {
    socket.emit('presence:away');
    await sleep(1400);
    socket.emit('presence:active');
    await sleep(300);
};

test('a signed-in person sees others come and go, a visitor without an account nobody', async () => {
    const [me, friend] = [idOf('a1'), idOf('b1')];
    connects.set(friend, [me]);
    const mine = await connect(me);
    const theirs = await connect(friend);
    const visitor = await connect(null);
    await sleep(200);
    assert.equal(await ask(visitor, { profileIds: [me] }), null);
    assert.equal((await ask(theirs, { profileIds: [me] })).statuses[me].isActive, true);
    visitor.updates.length = 0;
    theirs.updates.length = 0;
    await goAwayAndBack(mine);
    assert.deepEqual(changesOf(theirs, me), [false, true]);
    assert.deepEqual(visitor.updates, []);
});

test('two people with a block between them are offline for each other, also when it came later', async () => {
    const [me, other] = [idOf('a2'), idOf('b2')];
    const mine = await connect(me);
    const theirs = await connect(other);
    assert.equal((await ask(theirs, { profileIds: [me] })).statuses[me].isActive, true);
    blocks.push({ profile: me, blocked: other });
    theirs.updates.length = 0;
    await goAwayAndBack(mine);
    assert.deepEqual(changesOf(theirs, me), []);
    assert.deepEqual((await ask(theirs, { profileIds: [me] })).statuses[me], { isActive: false, lastSeen: null });
    assert.equal((await presence.getStatusFor(other, me)).isActive, false);
    assert.equal((await presence.getStatusFor(me, other)).isActive, false);
    // Unblocked: live again without watching anew.
    blocks.length = 0;
    await goAwayAndBack(mine);
    assert.deepEqual(changesOf(theirs, me), [false, true]);
});

test('no status when the blocks cannot be read', async () => {
    const [me, other] = [idOf('a3'), idOf('b3')];
    const mine = await connect(me);
    const theirs = await connect(other);
    await ask(theirs, { profileIds: [me] });
    theirs.updates.length = 0;
    blocksReadable = false;
    try {
        await goAwayAndBack(mine);
        assert.deepEqual(changesOf(theirs, me), []);
        assert.deepEqual(await ask(theirs, { profileIds: [me] }), { statuses: {} });
        await assert.rejects(presence.getStatusFor(other, me));
    } finally {
        blocksReadable = true;
    }
});

test('a short trip to another app is no news', async () => {
    const [me, other] = [idOf('a4'), idOf('b4')];
    const mine = await connect(me);
    const theirs = await connect(other);
    await ask(theirs, { profileIds: [me] });
    theirs.updates.length = 0;
    for (let i = 0; i < 5; i += 1) { mine.emit('presence:away'); mine.emit('presence:active'); }
    await sleep(1300);
    assert.deepEqual(changesOf(theirs, me), []);
});

test('one socket watches 2000 people, the ones asked for last, and not without end', async () => {
    const [me, other] = [idOf('a5'), idOf('b5')];
    const watcher = await connect(other);
    await ask(watcher, { profileIds: [me, { toString: 1 }, 5, 'presence:x', null] });
    const socket = io.sockets.sockets.get(watcher.id);
    assert.ok(socket.rooms.has(`presence:${me}`));
    const many = (from) => Array.from({ length: 500 }, (_, i) => (from + i).toString(16).padStart(24, '0'));
    for (let i = 0; i < 4; i += 1) await ask(watcher, { profileIds: many(i * 500) });
    const watched = [...socket.rooms].filter((name) => name.startsWith('presence:'));
    assert.equal(watched.length, 2001); // and their own
    assert.ok(!socket.rooms.has(`presence:${me}`));
    assert.ok(socket.rooms.has(`presence:${other}`));
    watcher.emit('presence:unsubscribe', [many(0)[1], other, { toString: 1 }]);
    await sleep(100);
    assert.ok(!socket.rooms.has(`presence:${many(0)[1]}`));
    assert.ok(socket.rooms.has(`presence:${other}`));

    const before = lookups;
    for (let i = 0; i < 150; i += 1) ask(watcher, { profileIds: [me] });
    await ask(watcher, { profileIds: [me] });
    assert.ok(lookups - before <= 100);
});
