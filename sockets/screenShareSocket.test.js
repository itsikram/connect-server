// End-to-end tests for "Request screen share" signaling: real Socket.IO
// server + clients, database stubbed.
// Run: node --test sockets/screenShareSocket.test.js
process.env.SCREEN_SHARE_REQUEST_TIMEOUT_MS = '400';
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
stub('../utils/db', {
    prisma: { profile: { findUnique: async ({ where }) => ({ id: where.id, fullName: `User ${where.id}`, profilePic: 'p.png' }) } },
});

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

test('sharing state is relayed to the other participant', async () => {
    const sharer = await connect('a5');
    const viewer = await connect('b5');
    const state = once(viewer, 'screen-share-state');
    sharer.emit('screen-share-state', { to: 'b5', channelName: 'c1', sharing: true });
    const s = await state;
    assert.deepEqual(s, { from: 'a5', channelName: 'c1', sharing: true });
    sharer.close();
    viewer.close();
});
