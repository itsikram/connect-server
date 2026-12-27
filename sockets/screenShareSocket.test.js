// End-to-end tests for "Request screen share" signaling: real Socket.IO
// server + clients, database stubbed.
// Run: node --test sockets/screenShareSocket.test.js
process.env.SCREEN_SHARE_REQUEST_TIMEOUT_MS = '1000';
process.env.SCREEN_SHARE_REQUESTER_GRACE_MS = '100';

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
// People whose id starts with "stranger" are nobody's connect; pairs as `${profile}>${blocked}`.
const blocked = new Set();
const talking = new Set();
stub('../utils/db', {
    isValidId: (id) => /^[a-z0-9]{2,20}$/.test(id),
    prisma: {
        profile: { findUnique: async ({ where }) => ({ id: where.id, fullName: `User ${where.id}`, profilePic: 'p.png' }) },
        profileConnect: { count: async ({ where }) => (/^stranger/.test(where.profile) || /^stranger/.test(where.connect) ? 0 : 1) },
        block: { count: async ({ where }) => where.OR.filter((row) => blocked.has(`${row.profile}>${row.blocked}`)).length },
    },
});
stub('./callingSocket', { areInCall: (a, b) => talking.has([a, b].sort().join('+')) });

const screenShareSocket = require('./screenShareSocket');

let io;
let url;
const clients = [];

test.before(async () => {
    const server = http.createServer();
    io = new Server(server);
    io.on('connection', (socket) => {
        const profileId = socket.handshake.query.profile;
        socket.join(String(profileId));
        screenShareSocket(io, socket, profileId);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    url = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
    clients.forEach((c) => c.close());
    io.close();
});

const connect = async (profile) => {
    const socket = connectClient(url, { query: { profile }, transports: ['websocket'], forceNew: true });
    clients.push(socket);
    await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
    });
    return socket;
};

const once = (socket, event, ms = 2000) =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), ms);
        socket.once(event, (data) => {
            clearTimeout(timer);
            resolve(data);
        });
    });

const noEvent = (socket, event, ms = 250) =>
    new Promise((resolve, reject) => {
        const handler = () => reject(new Error(`unexpected ${event}`));
        socket.once(event, handler);
        setTimeout(() => {
            socket.off(event, handler);
            resolve();
        }, ms);
    });

test('request reaches every device, duplicate is ignored, accept reaches the requester', async () => {
    const asker = await connect('a1');
    const web = await connect('b1');
    const phone = await connect('b1');

    const onWeb = once(web, 'screen-share-request');
    const onPhone = once(phone, 'screen-share-request');
    const sent = once(asker, 'screen-share-request-status');
    asker.emit('screen-share-request', { to: 'b1', channelName: 'a1-b1-x' });
    const [req] = await Promise.all([onWeb, onPhone]);
    assert.equal(req.from, 'a1');
    assert.equal(req.fromName, 'User a1');
    assert.equal(req.channelName, 'a1-b1-x');
    assert.ok(req.requestId);
    const status = await sent;
    assert.equal(status.status, 'sent');
    assert.equal(status.requestId, req.requestId);

    // A second tap while the first is unanswered: no second popup.
    const dup = once(asker, 'screen-share-request-status');
    await Promise.all([noEvent(web, 'screen-share-request'), asker.emit('screen-share-request', { to: 'b1' })]);
    assert.equal((await dup).status, 'pending');

    const answer = once(asker, 'screen-share-request-response');
    const phoneClosed = once(phone, 'screen-share-request-cancelled');
    web.emit('screen-share-response', { to: 'a1', requestId: req.requestId, accepted: true });
    const res = await answer;
    assert.equal(res.status, 'accepted');
    assert.equal(res.from, 'b1');
    assert.equal((await phoneClosed).reason, 'answered_elsewhere');
    assert.equal(screenShareSocket.pendingRequests.size, 0);
    [asker, web, phone].forEach((s) => s.close());
});

test('decline, wrong request id ignored', async () => {
    const asker = await connect('a2');
    const target = await connect('b2');
    const got = once(target, 'screen-share-request');
    asker.emit('screen-share-request', { to: 'b2' });
    const req = await got;
    await Promise.all([
        noEvent(asker, 'screen-share-request-response'),
        target.emit('screen-share-response', { to: 'a2', requestId: 'nope', accepted: true }),
    ]);
    const answer = once(asker, 'screen-share-request-response');
    target.emit('screen-share-response', { to: 'a2', requestId: req.requestId, accepted: false });
    assert.equal((await answer).status, 'declined');
    asker.close();
    target.close();
});

test('unanswered request times out on both sides; offline target is reported', async () => {
    const asker = await connect('a3');
    const target = await connect('b3');
    const got = once(target, 'screen-share-request');
    asker.emit('screen-share-request', { to: 'b3' });
    const req = await got;
    const timeoutAsker = once(asker, 'screen-share-request-response');
    const timeoutTarget = once(target, 'screen-share-request-cancelled');
    assert.equal((await timeoutAsker).status, 'timeout');
    const cancelled = await timeoutTarget;
    assert.equal(cancelled.reason, 'timeout');
    assert.equal(cancelled.requestId, req.requestId);
    // A late Accept after the timeout is dropped.
    await Promise.all([
        noEvent(asker, 'screen-share-request-response'),
        target.emit('screen-share-response', { to: 'a3', requestId: req.requestId, accepted: true }),
    ]);

    const offline = once(asker, 'screen-share-request-status');
    asker.emit('screen-share-request', { to: 'nobody' });
    assert.equal((await offline).status, 'offline');
    asker.close();
    target.close();
});

test('requester cancels, and a requester who leaves withdraws the request', async () => {
    const asker = await connect('a4');
    const target = await connect('b4');
    let got = once(target, 'screen-share-request');
    asker.emit('screen-share-request', { to: 'b4' });
    let req = await got;
    const cancelled = once(target, 'screen-share-request-cancelled');
    asker.emit('screen-share-request-cancel', { to: 'b4', requestId: req.requestId });
    assert.equal((await cancelled).reason, 'cancelled');

    got = once(target, 'screen-share-request');
    asker.emit('screen-share-request', { to: 'b4' });
    req = await got;
    const left = once(target, 'screen-share-request-cancelled');
    asker.close();
    const gone = await left;
    assert.equal(gone.reason, 'requester_left');
    assert.equal(gone.requestId, req.requestId);
    target.close();
});

test('sharing state is relayed to the other participant of the call only', async () => {
    const sharer = await connect('a5');
    const viewer = await connect('b5');
    const wrong = noEvent(viewer, 'screen-share-state');
    sharer.emit('screen-share-state', { to: 'b5', channelName: 'c5-b5-1', sharing: true });
    sharer.emit('screen-share-state', { to: 'b5', sharing: true });
    await wrong;
    const state = once(viewer, 'screen-share-state');
    sharer.emit('screen-share-state', { to: 'b5', channelName: 'a5-b5-1', sharing: true });
    assert.deepEqual(await state, { from: 'a5', channelName: 'a5-b5-1', sharing: true });
    sharer.close();
    viewer.close();
});

test('strangers, blocked people and room names are refused; two people in a call may ask', async () => {
    const target = await connect('b6');
    const friend = await connect('a6');
    const stranger = await connect('stranger6');
    const ask = async (socket, to) => {
        const status = once(socket, 'screen-share-request-status');
        socket.emit('screen-share-request', { to });
        return status;
    };
    const nothing = noEvent(target, 'screen-share-request', 400);

    const refused = await ask(stranger, 'b6');
    assert.equal(refused.status, 'offline');
    assert.match(refused.message, /connected/);
    // Blocked looks the same as somebody who is not online.
    blocked.add('b6>a6');
    assert.deepEqual(await ask(friend, 'b6'), await ask(friend, 'gone6').then((answer) => ({ ...answer, to: 'b6' })));
    blocked.clear();
    assert.equal((await ask(friend, 'presence:b6')).status, 'invalid');
    await nothing;
    // Nobody hears about a request that was refused.
    const quiet = noEvent(target, 'screen-share-request-cancelled');
    stranger.emit('screen-share-request-cancel', { to: 'b6', requestId: 'x' });
    await quiet;

    talking.add('b6+stranger6');
    const asked = once(target, 'screen-share-request');
    assert.equal((await ask(stranger, 'b6')).status, 'sent');
    assert.equal((await asked).from, 'stranger6');
    stranger.emit('screen-share-request-cancel', { to: 'b6' });
    await once(target, 'screen-share-request-cancelled');
    [target, friend, stranger].forEach((s) => s.close());
});

test('with several servers only the one that holds the request passes the answer on', async () => {
    process.env.PEER_SERVERS = 'http://127.0.0.1:9';
    const sentToPeers = [];
    const original = io.serverSideEmit;
    io.serverSideEmit = (...args) => sentToPeers.push(args);
    try {
        const asker = await connect('a7');
        const target = await connect('b7');
        // Nobody asked: a made-up answer gets nowhere, here or on the server that hears of it.
        const nothing = noEvent(asker, 'screen-share-request-response');
        target.emit('screen-share-response', { to: 'a7', requestId: 'made-up', accepted: true });
        await nothing;
        assert.equal(sentToPeers.length, 1);
        const stillNothing = noEvent(asker, 'screen-share-request-response');
        io.sockets._onServerSideEmit(sentToPeers[0]);
        await stillNothing;

        // The answer to a real request arrives from another server.
        const asked = once(target, 'screen-share-request');
        asker.emit('screen-share-request', { to: 'b7' });
        const { requestId } = await asked;
        const answer = once(asker, 'screen-share-request-response');
        const [event, message] = sentToPeers[0];
        io.sockets._onServerSideEmit([event, { ...message, requestId }]);
        assert.equal((await answer).status, 'accepted');
        [asker, target].forEach((s) => s.close());
    } finally {
        delete process.env.PEER_SERVERS;
        io.serverSideEmit = original;
    }
});
