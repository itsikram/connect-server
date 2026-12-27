// End-to-end tests for Connect Share: real Socket.IO server + clients and the
// real relay routes, database and auth stubbed. Run: node --test sockets/shareSocket.test.js
process.env.SHARE_NEARBY_DEBOUNCE_MS = '20';
process.env.SHARE_RELAY_WAIT_MS = '6000';
process.env.SHARE_RELAY_BUFFER_BYTES = String(3 * 1024 * 1024);
process.env.SHARE_OFFER_TTL_MS = '5000';
process.env.SHARE_RECHECK_MS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');

const stub = (relPath, exports) => {
    const resolved = require.resolve(path.join(__dirname, relPath));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
// a <-> b are connects; c is a stranger; d blocked a.
const CONNECTS = new Set(['a:b', 'b:a']);
const BLOCKS = [{ profile: 'd', blocked: 'a' }];
let blocksFail = false; // the database can't tell
const mayFail = () => { if (blocksFail) throw new Error('the database is away'); };
stub('../utils/db', {
    prisma: {
        profileConnect: {
            count: async ({ where }) => (CONNECTS.has(`${where.profile}:${where.connect}`) ? 1 : 0),
            findMany: async ({ where }) => [...CONNECTS]
                .filter((pair) => pair.startsWith(`${where.profile}:`))
                .map((pair) => ({ connect: pair.split(':')[1] })),
        },
        block: {
            count: async ({ where }) => mayFail() || where.OR
                .filter((row) => BLOCKS.some((b) => b.profile === row.profile && b.blocked === row.blocked)).length,
            findMany: async ({ where }) => mayFail() || BLOCKS.filter((b) => where.OR
                .some((row) => (row.profile && b.profile === row.profile) || (row.blocked && b.blocked === row.blocked))),
        },
        profile: {
            findUnique: async ({ where }) => ({ id: where.id, fullName: `User ${where.id}`, profilePic: `${where.id}.png`, username: where.id, isVerified: false }),
        },
    },
});
// Token "x" is profile x.
stub('../middlewares/isAuth', (req, res, next) => {
    if (!req.headers.authorization) return res.status(401).json({});
    req.profile = { id: req.headers.authorization, _id: req.headers.authorization };
    next();
});

const shareSocket = require('./shareSocket');
const shareRoutes = require('../Routes/shareRoutes');

let io;
let url;
const clients = [];

test.before(async () => {
    const app = express();
    app.use('/api/share', shareRoutes);
    const server = http.createServer(app);
    io = new Server(server);
    io.on('connection', (socket) => {
        const profileId = socket.handshake.query.profile;
        socket.join(String(profileId));
        shareSocket(io, socket, profileId);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    url = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
    clients.forEach((c) => c.close());
    io.close();
});

const connect = async (profile, publicIp = '203.0.113.5') => {
    const socket = connectClient(url, {
        query: { profile },
        transports: ['websocket'],
        forceNew: true,
        extraHeaders: { 'x-forwarded-for': publicIp },
    });
    clients.push(socket);
    await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
    });
    return socket;
};

const once = (socket, event, ms = 2000, test = () => true) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, handler); reject(new Error(`timed out waiting for ${event}`)); }, ms);
    const handler = (data) => {
        if (!test(data)) return;
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
    };
    socket.on(event, handler);
});
const ask = (socket, event, data) => new Promise((resolve) => socket.emit(event, data, resolve));
const lan = (ip, key = 'abcdefgh12') => ({ ips: [{ ip, prefix: 24 }], port: 53317, key });
// Closes the clients and waits until the server has seen them go, so the
// next test does not find them still online.
const close = async (...sockets) => {
    const ids = sockets.map((s) => s.id);
    sockets.forEach((s) => s.close());
    for (let i = 0; i < 150 && ids.some((id) => io.of('/').sockets.has(id)); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

test('subnets, addresses and lan details are checked', () => {
    assert.equal(shareSocket.subnetOf('192.168.1.77', 24), '192.168.1.0/24');
    assert.equal(shareSocket.subnetOf('10.37.21.122', 16), '10.37.0.0/16');
    assert.equal(shareSocket.sanitizeLan({ ips: [{ ip: '8.8.8.8' }], port: 53317, key: 'abcdefgh12' }), null);
    assert.equal(shareSocket.sanitizeLan({ ips: ['192.168.1.2'], port: 80, key: 'abcdefgh12' }), null);
    assert.deepEqual(shareSocket.sanitizeLan(lan('192.168.1.2')).subnets, ['192.168.1.0/24']);
    const v6 = { handshake: { headers: { 'x-forwarded-for': '2001:db8:aa:bb:1:2:3:4' } } };
    const v6b = { handshake: { headers: { 'x-forwarded-for': '2001:db8:aa:bb:9:9:9:9' } } };
    assert.equal(shareSocket.networkKeyOf(v6), shareSocket.networkKeyOf(v6b));
    // The address the last proxy saw counts, not one the client wrote before it.
    const key = (headers, address) => shareSocket.networkKeyOf({ handshake: { headers, address } });
    assert.equal(key({ 'x-forwarded-for': '198.51.100.1, 203.0.113.5' }), 'v4:203.0.113.5');
    assert.equal(key({ 'x-forwarded-for': '203.0.113.5, 10.0.0.3, ::1' }), 'v4:203.0.113.5');
    assert.equal(key({ 'x-forwarded-for': '198.51.100.1', 'cf-connecting-ip': '203.0.113.5' }), 'v4:203.0.113.5');
    assert.equal(key({}, '::ffff:127.0.0.1'), 'v4:127.0.0.1');
});

test('nearby: same network shows people, strangers elsewhere and blocks stay hidden', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const c = await connect('c');
    const cFar = await connect('c', '198.51.100.9');
    const d = await connect('d');

    await ask(a, 'share:hello', { deviceName: 'Pixel', platform: 'android', lan: lan('192.168.1.10'), nfc: true });
    await ask(b, 'share:hello', { deviceName: 'Honor', platform: 'android', lan: lan('192.168.1.11') });
    await ask(c, 'share:hello', { deviceName: 'Galaxy', platform: 'android', lan: lan('192.168.1.12') });
    await ask(cFar, 'share:hello', { deviceName: 'Far', platform: 'android', lan: lan('192.168.1.12') });
    await ask(d, 'share:hello', { deviceName: 'Blocked', platform: 'android', lan: lan('192.168.1.13') });
    const list = await once(a, 'share:nearby', 2000, (data) => data.devices.length >= 2);
    await settle();
    const names = list.devices.map((x) => x.profileId).sort();
    assert.deepEqual(names, ['b', 'c'], 'd blocked a; the far c is on another public address');
    const bEntry = list.devices.find((x) => x.profileId === 'b');
    assert.equal(bEntry.connect, true);
    assert.equal(bEntry.sameSubnet, true);
    assert.deepEqual(bEntry.lan, { ips: ['192.168.1.11'], port: 53317, key: 'abcdefgh12' });
    assert.equal(bEntry.name, 'User b');

    // c moves to another subnet behind the same address: a stranger, so gone.
    const without = once(a, 'share:nearby', 2000, (data) => !data.devices.some((x) => x.profileId === 'c'));
    await ask(c, 'share:hello', { deviceName: 'Galaxy', platform: 'android', lan: lan('10.0.0.12') });
    await without;
    // b on another subnet stays: a connect, shown as on another network.
    const moved = once(a, 'share:nearby', 2000, (data) => data.devices.some((x) => x.profileId === 'b' && !x.sameSubnet));
    await ask(b, 'share:hello', { deviceName: 'Honor', platform: 'android', lan: lan('10.0.0.11') });
    await moved;
    // Hidden: gone. Connects only: c cannot see b, a can.
    const hidden = once(a, 'share:nearby', 2000, (data) => !data.devices.some((x) => x.profileId === 'b'));
    await ask(b, 'share:hello', { visibility: 'hidden', lan: lan('192.168.1.11') });
    await hidden;
    const back = once(a, 'share:nearby', 2000, (data) => data.devices.some((x) => x.profileId === 'b'));
    await ask(c, 'share:hello', { lan: lan('192.168.1.12') });
    await ask(b, 'share:hello', { visibility: 'connects', lan: lan('192.168.1.11') });
    await back;
    await settle();
    const cView = await once(c, 'share:nearby', 2000, () => true).catch(() => null);
    if (cView) assert.ok(!cView.devices.some((x) => x.profileId === 'b'));
    // Leaving the screen removes the device.
    const gone = once(a, 'share:nearby', 2000, (data) => !data.devices.some((x) => x.profileId === 'b'));
    b.emit('share:bye');
    await gone;
    await close(a, b, c, cFar, d);
    await settle();
});

test('lan offers can be verified by the receiver only', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const c = await connect('c');
    await ask(a, 'share:hello', { deviceName: 'Pixel', lan: lan('192.168.1.10') });
    const announced = await ask(a, 'share:offer', { tid: 'lanTransfer1', to: 'b', via: 'lan', files: [{ name: 'a.jpg', size: 10, mime: 'image/jpeg' }] });
    assert.deepEqual(announced, { ok: true });
    const verified = await ask(b, 'share:verify', { tid: 'lanTransfer1' });
    assert.equal(verified.ok, true);
    assert.equal(verified.from.profileId, 'a');
    assert.equal(verified.from.deviceName, 'Pixel');
    assert.deepEqual(verified.files, [{ name: 'a.jpg', size: 10, mime: 'image/jpeg' }]);
    assert.equal((await ask(b, 'share:verify', { tid: 'lanTransfer1' })).ok, true, 'asked again: the first answer was lost');
    assert.equal((await ask(b, 'share:verify', { tid: 'lanTransfer1' })).ok, false, 'good for one transfer');
    await ask(a, 'share:offer', { tid: 'lanTransfer1', to: 'b', via: 'lan', files: verified.files });
    assert.equal((await ask(b, 'share:verify', { tid: 'lanTransfer1' })).ok, true);
    shareSocket.announcements.get('lanTransfer1').at -= 11 * 1000;
    assert.equal((await ask(b, 'share:verify', { tid: 'lanTransfer1' })).ok, false, 'and only for a moment');
    assert.equal((await ask(b, 'share:verify', { tid: 'unknownTid1' })).ok, false);

    // Somebody else asks: no answer, and the receiver still gets theirs.
    const files = [{ name: 'b.jpg', size: 20, mime: 'image/jpeg' }];
    await ask(a, 'share:offer', { tid: 'lanTransfer2', to: 'b', via: 'lan', files });
    assert.equal((await ask(c, 'share:verify', { tid: 'lanTransfer2' })).ok, false);
    assert.equal((await ask(c, 'share:offer', { tid: 'lanTransfer2', to: 'b', via: 'lan', files })).code, 'invalid');
    assert.equal((await ask(b, 'share:verify', { tid: 'lanTransfer2' })).from.profileId, 'a');

    // A block between the offer and the question.
    await ask(a, 'share:offer', { tid: 'lanTransfer3', to: 'b', via: 'lan', files });
    BLOCKS.push({ profile: 'b', blocked: 'a' });
    assert.equal((await ask(b, 'share:verify', { tid: 'lanTransfer3' })).ok, false);
    assert.equal((await ask(a, 'share:offer', { tid: 'lanTransfer4', to: 'b', via: 'lan', files })).code, 'unavailable');
    BLOCKS.pop();
    blocksFail = true;
    assert.equal((await ask(a, 'share:offer', { tid: 'lanTransfer4', to: 'b', via: 'lan', files })).code, 'unavailable');
    blocksFail = false;

    // Announcements are kept in memory: 60 in ten minutes.
    const more = await Promise.all(Array.from({ length: 70 }, (_, n) => ask(c, 'share:offer', { tid: `manyTransfer${n}`, to: 'b', via: 'lan', files })));
    assert.equal(more.filter((answer) => answer.ok).length, 59); // the refused one above counts
    assert.equal(more.at(-1).code, 'busy');
    const lookup = await ask(c, 'share:lookup', { profileId: 'a' });
    assert.equal(lookup.card.name, 'User a');
    await close(a, b, c);
});

const relay = (method, profile, route, body) => fetch(`${url}/api/share/relay/${route}`, {
    method,
    headers: { authorization: profile, 'content-type': 'application/octet-stream' },
    body,
});

test('live: offer, accept, relay with back-pressure, done', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const b2 = await connect('b');
    const c = await connect('c');
    const files = [{ name: 'video.mp4', size: 2.5 * 1024 * 1024, mime: 'video/mp4' }, { name: 'n.txt', size: 5, mime: 'text/plain' }];

    assert.equal((await ask(a, 'share:offer', { tid: 'liveTransfer0', to: 'c', via: 'live', files })).code, 'not_connected');
    const incoming = once(b, 'share:incoming');
    const incoming2 = once(b2, 'share:incoming');
    assert.deepEqual(await ask(a, 'share:offer', { tid: 'liveTransfer1', to: 'b', via: 'live', files }), { ok: true });
    const offer = await incoming;
    await incoming2;
    assert.equal(offer.from.name, 'User a');
    assert.equal(offer.total, files[0].size + files[1].size);

    // Not accepted yet: the relay refuses.
    assert.equal((await relay('PUT', 'a', 'liveTransfer1/0/0', Buffer.alloc(10))).status, 409);
    const answered = once(a, 'share:answered');
    const elsewhere = once(b2, 'share:closed');
    assert.deepEqual(await ask(b, 'share:answer', { tid: 'liveTransfer1', accept: true }), { ok: true });
    assert.equal((await answered).accept, true);
    assert.equal((await elsewhere).reason, 'answered-elsewhere');
    assert.equal((await ask(b2, 'share:answer', { tid: 'liveTransfer1', accept: true })).code, 'answered');

    // Only the sender may put, only the receiver may get.
    assert.equal((await relay('PUT', 'c', 'liveTransfer1/0/0', Buffer.alloc(10))).status, 403);
    assert.equal((await relay('GET', 'a', 'liveTransfer1/0/0')).status, 403);

    const MiB = 1024 * 1024;
    const chunks = [Buffer.alloc(MiB, 1), Buffer.alloc(MiB, 2), Buffer.alloc(MiB / 2, 3)];
    assert.equal((await relay('PUT', 'a', 'liveTransfer1/0/0', chunks[0])).status, 200);
    assert.equal((await relay('PUT', 'a', 'liveTransfer1/0/1', chunks[1])).status, 200);
    // Buffer (3 MiB) is full with the next whole MiB: waits, then says send again.
    const blocked = await relay('PUT', 'a', 'liveTransfer1/0/2', Buffer.alloc(MiB + 1));
    assert.equal(blocked.status, 400, 'over 1 MiB is refused');
    const third = relay('PUT', 'a', 'liveTransfer1/0/2', chunks[2]);
    assert.equal((await third).status, 200);
    // 2.5 MiB held: another MiB does not fit. Nobody reads, so "send again".
    assert.equal((await relay('PUT', 'a', 'liveTransfer1/1/0', Buffer.alloc(MiB, 4))).status, 429);
    let fourthDone = false;
    const fourthWait = relay('PUT', 'a', 'liveTransfer1/1/0', Buffer.alloc(MiB, 4)).then((r) => { fourthDone = true; return r; });

    const got0 = Buffer.from(await (await relay('GET', 'b', 'liveTransfer1/0/0')).arrayBuffer());
    assert.ok(got0.equals(chunks[0]));
    // Asking again (lost reply) gives the same chunk.
    const again = Buffer.from(await (await relay('GET', 'b', 'liveTransfer1/0/0')).arrayBuffer());
    assert.ok(again.equals(chunks[0]));
    await settle();
    assert.equal(fourthDone, false, 'chunk 0 is kept until chunk 1 is asked for');
    const got1 = Buffer.from(await (await relay('GET', 'b', 'liveTransfer1/0/1')).arrayBuffer());
    assert.ok(got1.equals(chunks[1]));
    assert.equal((await fourthWait).status, 200, 'room freed once chunk 0 was confirmed');
    const got2 = Buffer.from(await (await relay('GET', 'b', 'liveTransfer1/0/2')).arrayBuffer());
    assert.ok(got2.equals(chunks[2]));
    const got3 = Buffer.from(await (await relay('GET', 'b', 'liveTransfer1/1/0')).arrayBuffer());
    assert.ok(got3.equals(Buffer.alloc(MiB, 4)));
    // Nothing more: 204 after the wait.
    assert.equal((await relay('GET', 'b', 'liveTransfer1/1/1')).status, 204);

    const progress = once(a, 'share:progress');
    b.emit('share:progress', { tid: 'liveTransfer1', bytes: 1234 });
    assert.equal((await progress).bytes, 1234);
    const doneA = once(a, 'share:closed');
    b.emit('share:done', { tid: 'liveTransfer1' });
    assert.equal((await doneA).reason, 'done');
    assert.equal((await relay('GET', 'b', 'liveTransfer1/1/0')).status, 410);
    assert.equal(shareSocket.transfers.size, 0);
    await close(a, b, b2, c);
});

test('live: decline, offline, cancel and expiry', async () => {
    const a = await connect('a');
    const files = [{ name: 'x.pdf', size: 100, mime: 'application/pdf' }];
    assert.equal((await ask(a, 'share:offer', { tid: 'liveTransfer2', to: 'b', via: 'live', files })).code, 'offline');
    const b = await connect('b');

    const offer = once(b, 'share:incoming');
    await ask(a, 'share:offer', { tid: 'liveTransfer3', to: 'b', via: 'live', files });
    await offer;
    const declined = once(a, 'share:answered');
    await ask(b, 'share:answer', { tid: 'liveTransfer3', accept: false });
    assert.equal((await declined).accept, false);
    assert.equal(shareSocket.transfers.has('liveTransfer3'), false);

    await ask(a, 'share:offer', { tid: 'liveTransfer4', to: 'b', via: 'live', files });
    await ask(b, 'share:answer', { tid: 'liveTransfer4', accept: true });
    const cancelled = once(b, 'share:closed');
    const waiting = relay('GET', 'b', 'liveTransfer4/0/0');
    a.emit('share:cancel', { tid: 'liveTransfer4' });
    assert.equal((await cancelled).reason, 'cancelled');
    assert.equal((await waiting).status, 410, 'a waiting receiver is let go');

    const expired = once(a, 'share:closed', 10000);
    await ask(a, 'share:offer', { tid: 'liveTransfer5', to: 'b', via: 'live', files });
    assert.equal((await expired).reason, 'expired');
    await close(a, b);
});

test('nobody is listed while the blocks can not be read', async () => {
    const a = await connect('a');
    const c = await connect('c');
    blocksFail = true;
    assert.deepEqual(await ask(c, 'share:hello', { lan: lan('192.168.1.12') }), { ok: false, code: 'unavailable' });
    blocksFail = false;
    const list = once(a, 'share:nearby');
    await ask(a, 'share:hello', { lan: lan('192.168.1.10') });
    assert.deepEqual((await list).devices, []);
    const back = once(a, 'share:nearby', 2000, (data) => data.devices.length === 1);
    await ask(c, 'share:hello', { lan: lan('192.168.1.12') });
    await back;
    await close(a, c);
});

test('live: offers at the same time count each other, and a block ends a transfer', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const files = [{ name: 'x.pdf', size: 5000, mime: 'application/pdf' }];
    const offers = await Promise.all(Array.from({ length: 8 }, (_, n) => ask(a, 'share:offer', { tid: `sameTime${n}`, to: 'b', via: 'live', files })));
    assert.deepEqual(offers.map((offer) => offer.code || 'ok').sort(), ['busy', 'busy', 'busy', 'busy', 'busy', 'ok', 'ok', 'ok']);
    assert.equal(shareSocket.transfers.size, 3);
    const [first, second, third] = [...shareSocket.transfers.keys()];
    a.emit('share:cancel', { tid: third });

    assert.equal((await ask(b, 'share:answer', { tid: first, accept: true })).ok, true);
    assert.equal((await relay('PUT', 'a', `${first}/0/0`, Buffer.alloc(100, 1))).status, 200);
    blocksFail = true; // a database that is away does not cut a transfer off
    assert.equal((await relay('GET', 'b', `${first}/0/0`)).status, 200);
    // Nor does it end an offer: it can be accepted a moment later.
    assert.equal((await ask(b, 'share:answer', { tid: second, accept: true })).code, 'unavailable');
    assert.equal(shareSocket.transfers.get(second)?.state, 'offered');
    blocksFail = false;
    BLOCKS.push({ profile: 'b', blocked: 'a' });
    try {
        const closed = once(a, 'share:closed', 2000, (data) => data.tid === first);
        assert.equal((await relay('PUT', 'a', `${first}/0/1`, Buffer.alloc(100, 1))).status, 410);
        await closed;
        assert.equal((await ask(b, 'share:answer', { tid: second, accept: true })).code, 'gone');
        assert.equal(shareSocket.transfers.size, 0);
    } finally {
        BLOCKS.pop();
    }
    await close(a, b);
});

test('live: few chunks wait at once, the others are told to come again', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const MiB = 1024 * 1024;
    await ask(a, 'share:offer', { tid: 'waitingChunks', to: 'b', via: 'live', files: [{ name: 'v.mp4', size: 20 * MiB, mime: 'video/mp4' }] });
    await ask(b, 'share:answer', { tid: 'waitingChunks', accept: true });
    for (let seq = 0; seq < 3; seq += 1) assert.equal((await relay('PUT', 'a', `waitingChunks/0/${seq}`, Buffer.alloc(MiB))).status, 200);
    const started = Date.now();
    const statuses = [];
    const puts = Array.from({ length: 7 }, (_, n) => relay('PUT', 'a', `waitingChunks/0/${n + 3}`, Buffer.alloc(MiB)).then((r) => statuses.push([r.status, Date.now() - started])));
    await Promise.all(puts);
    assert.ok(statuses.every(([status]) => status === 429));
    assert.equal(statuses.filter(([, ms]) => ms < 5000).length, 3, 'three are refused at once');
    a.emit('share:cancel', { tid: 'waitingChunks' });
    await settle();
    await close(a, b);
});
