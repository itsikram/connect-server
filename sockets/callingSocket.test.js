// End-to-end tests for call signaling: real Socket.IO server + clients, with
// the database and push senders stubbed. Run: node --test sockets/callingSocket.test.js
// Well above the 300 ms the tests wait for "nothing happens", or a busy computer
// lets the call ring out before it is answered.
const RING_MS = 1000;
const PAST_RINGING_MS = RING_MS + 300;
process.env.CALL_RING_TIMEOUT_MS = String(RING_MS);
process.env.CALLER_DISCONNECT_GRACE_MS = '150';
process.env.CALL_CROSSED_RING_DELAY_MS = '100';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');

const pushes = [];
const savedMessages = [];
// Pairs where one blocked the other, as `${profile}>${blocked}`.
const blocked = new Set();
let blocksReadable = true;

const stub = (relPath, exports) => {
    const resolved = require.resolve(path.join(__dirname, relPath));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

const fakeProfile = (id) => ({ id, _id: id, fullName: `User ${id}`, profilePic: '', user: null });
stub('../utils/db', {
    populated: (row) => row,
    isValidId: (id) => /^[\w-]{1,40}$/.test(id),
    prisma: {
        profile: { findUnique: async ({ where }) => fakeProfile(where.id) },
        block: {
            count: async ({ where }) => {
                if (!blocksReadable) throw new Error('no database');
                return where.OR.filter((row) => blocked.has(`${row.profile}>${row.blocked}`)).length;
            },
        },
        message: {
            create: async ({ data }) => {
                const id = `m${savedMessages.length + 1}`;
                const message = { ...data, id, _id: id, parent: null };
                savedMessages.push(message);
                return message;
            },
        },
    },
});
stub('../utils/pushNotifications', { sendPushToProfile: async (to, p) => pushes.push({ kind: 'fcm', to, p }) });
stub('../utils/webPush', { sendWebPushToProfile: async (to, p) => pushes.push({ kind: 'web', to, p }) });
stub('../utils/ringtone', { getIncomingCallAlertForProfile: async () => ({ id: 1, webSrc: '/r.mp3' }) });

const callingSocket = require('./callingSocket');

let io;
let url;
const clients = [];

test.before(async () => {
    const server = http.createServer();
    io = new Server(server);
    io.on('connection', (socket) => {
        const profileId = socket.handshake.query.profile;
        socket.join(String(profileId));
        callingSocket(io, socket, profileId, new Map());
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

const noEvent = (socket, event, ms = 300) =>
    new Promise((resolve, reject) => {
        const handler = () => reject(new Error(`unexpected ${event}`));
        socket.once(event, handler);
        setTimeout(() => {
            socket.off(event, handler);
            resolve();
        }, ms);
    });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('audio call: ring, answer on one device, stop ringing on the other, end and log duration', async () => {
    const caller = await connect('a1');
    const calleeWeb = await connect('b1');
    const calleePhone = await connect('b1');
    const channelName = 'a1-b1';

    const ringWeb = once(calleeWeb, 'incoming-audio-call');
    const ringPhone = once(calleePhone, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b1', channelName, isAudio: true });
    const [incoming] = await Promise.all([ringWeb, ringPhone]);
    assert.equal(incoming.from, 'a1');
    assert.equal(incoming.channelName, channelName);
    assert.equal(incoming.isAudio, true);
    assert.equal(incoming.callerName, 'User a1');

    // "Ringing..." status reaches the caller.
    const status = once(caller, 'updated-call-status');
    calleeWeb.emit('update-call-status', { to: 'a1', status: 'Ringing...', channelName });
    assert.equal((await status).status, 'Ringing...');

    const accepted = once(caller, 'call-accepted');
    const echo = once(calleeWeb, 'call-accepted');
    const phoneStops = once(calleePhone, 'audio-call-cancelled');
    calleeWeb.emit('answer-call', { to: 'a1', channelName, isAudio: true });
    const acc = await accepted;
    assert.equal(acc.channelName, channelName);
    assert.equal(acc.isAudio, true);
    // The caller learns who answered; the answering device learns who called.
    assert.equal(acc.callerId, 'b1');
    assert.equal(acc.callerName, 'User b1');
    const echoed = await echo;
    assert.equal(echoed.callerId, 'a1');
    assert.equal(echoed.callerName, 'User a1');
    assert.equal((await phoneStops).reason, 'answered_elsewhere');

    // A late duplicate reject from the other device must not kill the call.
    await Promise.all([
        noEvent(caller, 'audio-call-rejected'),
        calleePhone.emit('audio-call-reject', { to: 'a1', channelName }),
    ]);

    await sleep(1100);
    const ended = once(calleeWeb, 'audio-call-ended');
    caller.emit('audio-call-end', { to: 'b1', channelName });
    assert.equal((await ended).channelName, channelName);
    await sleep(50);
    const log = savedMessages.filter((m) => m.room === 'a1_b1').pop();
    assert.equal(log.callEvent, 'ended');
    assert.equal(log.callType, 'audio');
    assert.ok(log.duration >= 1, `duration ${log.duration}`);
});

test('video call declined: caller hears "declined", missed-call log written', async () => {
    const caller = await connect('a2');
    const callee = await connect('b2');
    const channelName = 'a2-b2';
    const ring = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'b2', channelName, isAudio: false });
    const incoming = await ring;
    assert.equal(incoming.isAudio, false);

    const rejected = once(caller, 'video-call-rejected');
    callee.emit('video-call-reject', { to: 'a2', channelName });
    const r = await rejected;
    assert.equal(r.reason, 'declined');
    assert.equal(r.channelName, channelName);
    await sleep(50);
    const log = savedMessages.filter((m) => m.room === 'a2_b2').pop();
    assert.equal(log.callEvent, 'missed');
    assert.equal(log.callType, 'video');
});

test('client-side busy reject is reported as "busy"', async () => {
    const caller = await connect('a3');
    const callee = await connect('b3');
    const channelName = 'a3-b3';
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b3', channelName, isAudio: true });
    await ring;
    const rejected = once(caller, 'audio-call-rejected');
    callee.emit('audio-call-reject', { to: 'a3', channelName, reason: 'busy' });
    assert.equal((await rejected).reason, 'busy');
});

test('calling someone already on a call: instant busy, callee not rung, missed call logged', async () => {
    const x = await connect('x4');
    const y = await connect('y4');
    const z = await connect('z4');
    const ring = once(y, 'incoming-video-call');
    x.emit('video-call', { to: 'y4', channelName: 'x4-y4', isAudio: false });
    await ring;
    y.emit('answer-call', { to: 'x4', channelName: 'x4-y4', isAudio: false });
    await once(x, 'call-accepted');

    const busy = once(z, 'audio-call-rejected');
    const notRung = noEvent(y, 'incoming-audio-call', 400);
    z.emit('audio-call', { to: 'y4', channelName: 'z4-y4', isAudio: true });
    const r = await busy;
    assert.equal(r.reason, 'busy');
    assert.equal(r.channelName, 'z4-y4');
    await notRung;
    await sleep(50);
    assert.ok(pushes.some((p) => p.to === 'y4' && /Missed audio call/.test(p.p.title)));

    // Once that call ends, y4 can be called again.
    x.emit('video-call-end', { to: 'y4', channelName: 'x4-y4' });
    await once(y, 'video-call-ended');
    const ringAgain = once(y, 'incoming-audio-call');
    z.emit('audio-call', { to: 'y4', channelName: 'z4-y4', isAudio: true });
    await ringAgain;
    z.emit('audio-call-cancel', { to: 'y4', channelName: 'z4-y4' });
    await once(y, 'audio-call-cancelled');
});

test('stale accepted call with a disconnected peer does not make someone busy', async () => {
    const p = await connect('p5');
    const q = await connect('q5');
    const r = await connect('r5');
    const ring = once(q, 'incoming-audio-call');
    p.emit('audio-call', { to: 'q5', channelName: 'p5-q5', isAudio: true });
    await ring;
    q.emit('answer-call', { to: 'p5', channelName: 'p5-q5', isAudio: true });
    await once(p, 'call-accepted');
    // p's app is killed mid-call: no end event ever arrives.
    p.close();
    await sleep(100);
    const rings = once(q, 'incoming-video-call');
    r.emit('video-call', { to: 'q5', channelName: 'r5-q5', isAudio: false });
    await rings;
    r.emit('video-call-cancel', { to: 'q5', channelName: 'r5-q5' });
});

test('caller cancels while ringing: every callee device stops, missed call pushed', async () => {
    const caller = await connect('a6');
    const callee = await connect('b6');
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b6', channelName: 'a6-b6', isAudio: true });
    await ring;
    const cancelled = once(callee, 'audio-call-cancelled');
    caller.emit('audio-call-cancel', { to: 'b6', channelName: 'a6-b6' });
    assert.equal((await cancelled).channelName, 'a6-b6');
    await sleep(50);
    assert.ok(pushes.some((p) => p.to === 'b6' && p.p.data?.type === 'missed_call'));
});

// A phone where Connect is closed rings because of a push; only a push stops it.
const stopPushes = (to) => pushes.filter((p) => p.to === to && p.p.data?.callHandled);

for (const [how, event] of [['answered', 'answer-call'], ['declined', 'audio-call-reject']]) {
    test(`${how} on one device: the closed phones are told to stop ringing, once`, async () => {
        const [a, b] = [`x-${how}`, `y-${how}`];
        const caller = await connect(a);
        const callee = await connect(b);
        const ring = once(callee, 'incoming-audio-call');
        caller.emit('audio-call', { to: b, channelName: `${a}-${b}`, isAudio: true });
        await ring;
        const reply = { to: a, channelName: `${a}-${b}`, isAudio: true, pushToken: 'this-phone' };
        callee.emit(event, reply);
        callee.emit(event, reply); // a re-sent answer
        await sleep(80);
        const sent = stopPushes(b);
        assert.deepEqual(sent.map((p) => p.kind).sort(), ['fcm', 'web']);
        const fcm = sent.find((p) => p.kind === 'fcm').p;
        assert.equal(fcm.exceptToken, 'this-phone', 'the phone that did it is left out');
        assert.equal(fcm.data.type, 'missed_call', 'what installed apps stop ringing for');
        assert.equal(fcm.data.callHandled, how);
        assert.equal(fcm.data.channelName, `${a}-${b}`);
        assert.equal(fcm.data.callerId, a);
        assert.equal(fcm.title, `Call ${how}`);
        assert.equal(fcm.body, `Audio call from User ${a}`);
        caller.emit('audio-call-end', { to: b, channelName: `${a}-${b}` });
    });
}

test('a device in another call says busy: a missed call, not "declined"', async () => {
    const caller = await connect('z1');
    const callee = await connect('z2');
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'z2', channelName: 'z1-z2', isAudio: true });
    await ring;
    const rejected = once(caller, 'audio-call-rejected');
    callee.emit('audio-call-reject', { to: 'z1', channelName: 'z1-z2', reason: 'busy', pushToken: 'this-phone' });
    assert.equal((await rejected).reason, 'busy');
    await sleep(80);
    assert.deepEqual(stopPushes('z2'), []);
    const missed = pushes.filter((p) => p.to === 'z2' && p.p.data?.type === 'missed_call');
    assert.deepEqual(missed.map((p) => p.kind).sort(), ['fcm', 'web']);
    assert.equal(missed[0].p.title, 'Missed audio call');
});

test('answered on the website: every phone is told', async () => {
    const caller = await connect('w1');
    const callee = await connect('w2');
    const ring = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'w2', channelName: 'w1-w2', isAudio: false });
    await ring;
    callee.emit('answer-call', { to: 'w1', channelName: 'w1-w2', isAudio: false, pushToken: '' });
    await sleep(80);
    assert.equal(stopPushes('w2').find((p) => p.kind === 'fcm').p.exceptToken, '');
    caller.emit('video-call-end', { to: 'w2', channelName: 'w1-w2' });
});

test('answered by an app too old to say which phone it is: nothing is pushed', async () => {
    const caller = await connect('v1');
    const callee = await connect('v2');
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'v2', channelName: 'v1-v2', isAudio: true });
    await ring;
    const accepted = once(caller, 'call-accepted');
    callee.emit('answer-call', { to: 'v1', channelName: 'v1-v2', isAudio: true });
    await accepted;
    await sleep(80);
    assert.deepEqual(stopPushes('v2'), []);
    caller.emit('audio-call-end', { to: 'v2', channelName: 'v1-v2' });
});

test('declined with the notification: the other phones stop too', async () => {
    const caller = await connect('n1');
    const callee = await connect('n2');
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'n2', channelName: 'n1-n2', isAudio: true });
    await ring;
    await callingSocket.rejectCallFromPush(io, 'n2', { callerId: 'n1', channelName: 'n1-n2', pushToken: 'locked-phone' }, true);
    await sleep(50);
    const fcm = stopPushes('n2').find((p) => p.kind === 'fcm').p;
    assert.equal(fcm.exceptToken, 'locked-phone');
    assert.equal(fcm.data.callHandled, 'declined');
});

test('unanswered call times out: caller gets call-not-accepted, callee stops ringing', async () => {
    const caller = await connect('a7');
    const callee = await connect('b7');
    const ring = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'b7', channelName: 'a7-b7', isAudio: false });
    await ring;
    const [notAccepted, cancelled] = await Promise.all([
        once(caller, 'call-not-accepted'),
        once(callee, 'video-call-cancelled'),
    ]);
    assert.equal(notAccepted.isAudio, false);
    assert.equal(cancelled.reason, 'timeout');
});

test('caller disconnects while ringing: callee stops ringing after the grace period', async () => {
    const caller = await connect('a8');
    const callee = await connect('b8');
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b8', channelName: 'a8-b8', isAudio: true });
    await ring;
    const cancelled = once(callee, 'audio-call-cancelled');
    caller.close();
    assert.equal((await cancelled).reason, 'caller_disconnected');
});

test('caller reconnecting within the grace period keeps the call ringing', async () => {
    const caller = await connect('a9');
    const callee = await connect('b9');
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b9', channelName: 'a9-b9', isAudio: true });
    await ring;
    caller.close();
    const back = await connect('a9');
    await noEvent(callee, 'audio-call-cancelled', 300);
    const accepted = once(back, 'call-accepted');
    callee.emit('answer-call', { to: 'a9', channelName: 'a9-b9', isAudio: true });
    await accepted;
    back.emit('audio-call-end', { to: 'b9', channelName: 'a9-b9' });
    await once(callee, 'audio-call-ended');
});

test('a late end for an earlier call does not end the next call between the same pair', async () => {
    const caller = await connect('a11');
    const callee = await connect('b11');
    const first = 'a11-b11-first';
    const second = 'a11-b11-second';

    const ring1 = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'b11', channelName: first, isAudio: false });
    await ring1;
    callee.emit('answer-call', { to: 'a11', channelName: first, isAudio: false });
    await once(caller, 'call-accepted');
    caller.emit('video-call-end', { to: 'b11', channelName: first });
    await once(callee, 'video-call-ended');

    const ring2 = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'b11', channelName: second, isAudio: false });
    assert.equal((await ring2).channelName, second);

    // The callee's app also saw the first call's peer leave and sends its own
    // end for it, late (e.g. queued while its socket reconnected).
    await Promise.all([
        noEvent(caller, 'video-call-ended', 300),
        noEvent(callee, 'video-call-cancelled', 300),
        callee.emit('video-call-end', { to: 'a11', channelName: first }),
    ]);

    const accepted = once(caller, 'call-accepted');
    callee.emit('answer-call', { to: 'a11', channelName: second, isAudio: false });
    assert.equal((await accepted).channelName, second);
    caller.emit('video-call-end', { to: 'b11', channelName: second });
    await once(callee, 'video-call-ended');
});

test('decline from a push notification closes the call like a socket decline', async () => {
    const caller = await connect('a12');
    const calleeWeb = await connect('b12');
    const channelName = 'a12-b12-push';
    const ring = once(calleeWeb, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b12', channelName, isAudio: true });
    await ring;

    const rejected = once(caller, 'audio-call-rejected');
    const webStops = once(calleeWeb, 'audio-call-cancelled');
    await callingSocket.rejectCallFromPush(io, 'b12', { callerId: 'a12', channelName }, true);
    assert.equal((await rejected).reason, 'declined');
    assert.equal((await webStops).reason, 'rejected_elsewhere');

    // The phone also sends the socket reject; the ring timer was cleared, so
    // the caller is neither told twice nor timed out later.
    await Promise.all([
        noEvent(caller, 'audio-call-rejected', PAST_RINGING_MS),
        noEvent(caller, 'call-not-accepted', PAST_RINGING_MS),
        calleeWeb.emit('audio-call-reject', { to: 'a12', channelName }),
    ]);
    await sleep(50);
    const logs = savedMessages.filter((m) => m.room === 'a12_b12');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].callEvent, 'missed');
});

test('a decline from a push never ends a call that was answered', async () => {
    const caller = await connect('a13');
    const callee = await connect('b13');
    const channelName = 'a13-b13-answered';
    const ring = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'b13', channelName, isAudio: false });
    await ring;
    callee.emit('answer-call', { to: 'a13', channelName, isAudio: false });
    await once(caller, 'call-accepted');
    await Promise.all([
        noEvent(caller, 'video-call-rejected', 300),
        callingSocket.rejectCallFromPush(io, 'b13', { callerId: 'a13', channelName }, false),
    ]);
    caller.emit('video-call-end', { to: 'b13', channelName });
    await once(callee, 'video-call-ended');
});

test('answering a call that already ended closes the answering device', async () => {
    const caller = await connect('a14');
    const callee = await connect('b14');
    const channelName = 'a14-b14-gone';
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b14', channelName, isAudio: true });
    await ring;
    caller.emit('audio-call-cancel', { to: 'b14', channelName });
    await once(callee, 'audio-call-cancelled');

    const closed = once(callee, 'audio-call-cancelled');
    await Promise.all([
        noEvent(caller, 'call-accepted', 300),
        callee.emit('answer-call', { to: 'a14', channelName, isAudio: true }),
    ]);
    assert.equal((await closed).reason, 'ended');
});

test('the callee answering again from a reconnected socket keeps the call', async () => {
    const caller = await connect('a15');
    const phone = await connect('b15');
    const channelName = 'a15-b15-reconnect';
    const ring = once(phone, 'incoming-video-call');
    caller.emit('video-call', { to: 'b15', channelName, isAudio: false });
    await ring;
    phone.emit('answer-call', { to: 'a15', channelName, isAudio: false });
    await once(caller, 'call-accepted');

    // The phone's socket dropped and came back with a new id; its queued
    // answer is sent again.
    phone.close();
    await sleep(100);
    const back = await connect('b15');
    await Promise.all([
        noEvent(back, 'video-call-cancelled', 300),
        back.emit('answer-call', { to: 'a15', channelName, isAudio: false }),
    ]);
    caller.emit('video-call-end', { to: 'b15', channelName });
    await once(back, 'video-call-ended');
});

test('another server answering the call stops this server\'s ring timer', async () => {
    const caller = await connect('a16');
    const callee = await connect('b16');
    const channelName = 'a16-b16-peer';
    const ring = once(callee, 'incoming-video-call');
    caller.emit('video-call', { to: 'b16', channelName, isAudio: false });
    await ring;

    // The answer reached a sibling server, which relays call-accepted itself
    // and syncs this server.
    await callingSocket.applyCallSync(io, { type: 'answered', channelName, by: 'b16' });
    await noEvent(caller, 'call-not-accepted', PAST_RINGING_MS);

    // The hang-up also lands on the sibling: this server closes and logs it.
    await callingSocket.applyCallSync(io, { type: 'finished', channelName, by: 'b16', reason: 'ended' });
    await sleep(50);
    const log = savedMessages.filter((m) => m.room === 'a16_b16').pop();
    assert.equal(log.callEvent, 'ended');

    // Strangers cannot change someone else's call.
    const ring2 = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b16', channelName: 'a16-b16-peer2', isAudio: true });
    await ring2;
    await callingSocket.applyCallSync(io, { type: 'answered', channelName: 'a16-b16-peer2', by: 'zz' });
    const timedOut = await once(caller, 'call-not-accepted', 1500);
    assert.equal(timedOut.channelName, 'a16-b16-peer2');
});

test('a stranger who knows the channel cannot answer, end or take over the call', async () => {
    const caller = await connect('a17');
    const callee = await connect('b17');
    const stranger = await connect('c17');
    const channelName = 'a17-b17-hijack';
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b17', channelName, isAudio: true });
    await ring;

    await Promise.all([
        noEvent(caller, 'call-accepted'),
        noEvent(caller, 'audio-call-rejected'),
        noEvent(callee, 'audio-call-cancelled'),
        noEvent(callee, 'audio-call-ended'),
        noEvent(stranger, 'updated-call-status'),
        stranger.emit('answer-call', { to: 'a17', channelName, isAudio: true }),
        stranger.emit('audio-call-end', { to: 'b17', channelName }),
        stranger.emit('audio-call-cancel', { to: 'b17', channelName }),
        stranger.emit('audio-call-reject', { to: 'a17', channelName }),
        stranger.emit('audio-call', { to: 'd17', channelName, isAudio: true }),
    ]);

    // The real callee still answers the call.
    const accepted = once(caller, 'call-accepted');
    callee.emit('answer-call', { to: 'a17', channelName, isAudio: true });
    assert.equal((await accepted).callerId, 'b17');

    // Video filters reach the other participant only.
    const filtered = once(caller, 'apply-video-filter');
    callee.emit('filter-video', { to: 'a17', filter: 'video-vivid-warm' });
    assert.deepEqual(await filtered, { friendId: 'b17', filter: 'video-vivid-warm' });
    await Promise.all([
        noEvent(caller, 'apply-video-filter'),
        stranger.emit('filter-video', { to: 'a17', filter: 'video-vivid-cool' }),
    ]);

    caller.emit('audio-call-end', { to: 'b17', channelName });
    await once(callee, 'audio-call-ended');
});

test('offline callee: caller sees "Calling..." and the callee gets a push', async () => {
    const caller = await connect('a10');
    const status = once(caller, 'updated-call-status');
    caller.emit('video-call', { to: 'b10', channelName: 'a10-b10', isAudio: false });
    const s = await status;
    assert.equal(s.from, 'b10');
    assert.equal(s.status, 'Calling...');
    await sleep(50);
    assert.ok(pushes.some((p) => p.to === 'b10' && p.p.data?.type === 'incoming_call'));
    caller.emit('video-call-cancel', { to: 'b10', channelName: 'a10-b10' });
});

// Several devices on each side: only the device that placed the call and the
// device whose answer the server accepted may join the call (all of a
// profile's devices join Agora under one uid). The apps join only after the
// "call-accepted" echo below (web src/rtc/answerGate.js, app lib/answerGate.ts).
test('two callee devices answer at the same moment: exactly one is confirmed, the other told answered_elsewhere', async () => {
    const callerPhone = await connect('a18');
    const callerWeb = await connect('a18'); // idle: placed nothing
    const calleeWeb = await connect('b18');
    const calleePhone = await connect('b18');
    const channelName = 'a18-b18-1';
    const rung = Promise.all([once(calleeWeb, 'incoming-video-call'), once(calleePhone, 'incoming-video-call')]);
    callerPhone.emit('video-call', { to: 'b18', channelName, isAudio: false });
    await rung;

    const outcome = (socket) => new Promise((resolve) => {
        socket.once('call-accepted', (d) => resolve({ kind: 'confirmed', d }));
        socket.once('video-call-cancelled', (d) => resolve({ kind: 'cancelled', d }));
    });
    const callerAccepted = [];
    callerPhone.on('call-accepted', (d) => callerAccepted.push(d));
    const idleAccepted = [];
    callerWeb.on('call-accepted', (d) => idleAccepted.push(d));
    const results = Promise.all([outcome(calleeWeb), outcome(calleePhone)]);
    calleeWeb.emit('answer-call', { to: 'a18', channelName, isAudio: false });
    calleePhone.emit('answer-call', { to: 'a18', channelName, isAudio: false });
    const [web, phone] = await results;
    const kinds = [web.kind, phone.kind].sort();
    assert.deepEqual(kinds, ['cancelled', 'confirmed']);
    const loser = web.kind === 'cancelled' ? web : phone;
    assert.equal(loser.d.reason, 'answered_elsewhere');
    assert.equal(loser.d.channelName, channelName);
    await sleep(100);
    // The caller hears the answer once; its idle device gets the same event
    // with the channel, which the apps ignore (not the call they placed).
    assert.equal(callerAccepted.length, 1);
    assert.equal(idleAccepted.length, 1);
    assert.equal(idleAccepted[0].channelName, channelName);

    callerPhone.emit('video-call-end', { to: 'b18', channelName });
    await once(web.kind === 'confirmed' ? calleeWeb : calleePhone, 'video-call-ended');
});

test('Accept on a device that kept ringing after another answered: answered_elsewhere, caller not told again', async () => {
    const caller = await connect('a19');
    const calleeWeb = await connect('b19');
    const channelName = 'a19-b19-1';
    const ring = once(calleeWeb, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'b19', channelName, isAudio: true });
    await ring;
    const echo = once(calleeWeb, 'call-accepted');
    calleeWeb.emit('answer-call', { to: 'a19', channelName, isAudio: true });
    await echo;

    // The phone rang by push only (no socket then); it opens later and answers.
    const latePhone = await connect('b19');
    const closed = once(latePhone, 'audio-call-cancelled');
    await Promise.all([
        noEvent(caller, 'call-accepted'),
        noEvent(latePhone, 'call-accepted'),
        latePhone.emit('answer-call', { to: 'a19', channelName, isAudio: true }),
    ]);
    assert.equal((await closed).reason, 'answered_elsewhere');

    caller.emit('audio-call-end', { to: 'b19', channelName });
    await once(calleeWeb, 'audio-call-ended');
});

test('a blocked person cannot ring, in either direction', async () => {
    const blocker = await connect('blocker');
    const caller = await connect('blockedcaller');
    let rang = 0;
    blocker.on('incoming-audio-call', () => { rang += 1; });
    caller.on('incoming-video-call', () => { rang += 1; });
    blocked.add('blocker>blockedcaller');
    const pushesBefore = pushes.length;

    const first = once(caller, 'audio-call-rejected');
    caller.emit('audio-call', { to: 'blocker', channelName: 'blockedcaller-blocker-1' });
    assert.equal((await first).reason, 'declined');

    const second = once(blocker, 'video-call-rejected');
    blocker.emit('video-call', { to: 'blockedcaller', channelName: 'blocker-blockedcaller-2' });
    assert.equal((await second).channelName, 'blocker-blockedcaller-2');

    // Longer than the ring timeout: no missed call may follow either.
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(rang, 0);
    assert.equal(pushes.length, pushesBefore);

    blocked.clear();
    const rings = once(blocker, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'blocker', channelName: 'blockedcaller-blocker-3' });
    assert.equal((await rings).from, 'blockedcaller');
    caller.emit('audio-call-cancel', { to: 'blocker', channelName: 'blockedcaller-blocker-3' });
});

test('call state for a phone that rings from a push: ringing, accepted, finished, unknown', async () => {
    const caller = await connect('s1');
    const callee = await connect('s2');

    const first = 's1-s2-state-1';
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 's2', channelName: first, isAudio: true });
    await ring;
    assert.equal(callingSocket.callState(first, 's2'), 'ringing');
    assert.equal(callingSocket.callState(first, 's1'), 'ringing');
    assert.equal(callingSocket.callState(first, 'stranger'), 'unknown');
    assert.equal(callingSocket.callState('never-a-call', 's2'), 'unknown');

    // The caller hangs up before the phone is connected: the phone can still find out.
    const stopped = once(callee, 'audio-call-cancelled');
    caller.emit('audio-call-cancel', { to: 's2', channelName: first });
    await stopped;
    assert.equal(callingSocket.callState(first, 's2'), 'finished');

    const second = 's1-s2-state-2';
    const ringAgain = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 's2', channelName: second, isAudio: true });
    await ringAgain;
    const accepted = once(caller, 'call-accepted');
    callee.emit('answer-call', { to: 's1', channelName: second, isAudio: true });
    await accepted;
    assert.equal(callingSocket.callState(second, 's2'), 'accepted');

    const ended = once(callee, 'audio-call-ended');
    caller.emit('audio-call-end', { to: 's2', channelName: second });
    await ended;
    assert.equal(callingSocket.callState(second, 's2'), 'finished');
});

/* ---------- two people calling each other at the same moment -------------- */

test('both call each other at once: one call goes on, nobody is told "busy"', async () => {
    const anna = await connect('x1');
    const ben = await connect('y1');
    const annas = 'x1-y1-one';
    const bens = 'y1-x1-two';

    const firstRing = once(ben, 'incoming-audio-call');
    const annaRejected = noEvent(anna, 'audio-call-rejected', 900);
    const benRejected = noEvent(ben, 'audio-call-rejected', 900);
    const bensCallCloses = once(ben, 'audio-call-cancelled');
    anna.emit('audio-call', { to: 'y1', channelName: annas, isAudio: true });
    ben.emit('audio-call', { to: 'x1', channelName: bens, isAudio: true });
    // An app that is placing a call answers a call that comes in with "busy".
    await firstRing;
    ben.emit('audio-call-reject', { to: 'x1', channelName: annas, reason: 'busy' });

    const closed = await bensCallCloses;
    assert.equal(closed.channelName, bens);
    assert.equal(closed.reason, 'crossed');

    // Ben's screen is free again: Anna's call rings on it.
    const again = await once(ben, 'incoming-audio-call');
    assert.equal(again.channelName, annas);
    assert.equal(again.from, 'x1');
    assert.equal(again.callerName, 'User x1');
    assert.equal(again.crossed, true);
    const accepted = once(anna, 'call-accepted');
    ben.emit('answer-call', { to: 'x1', channelName: annas, isAudio: true });
    assert.equal((await accepted).channelName, annas);
    await Promise.all([annaRejected, benRejected]);
    assert.equal(callingSocket.callState(annas, 'y1'), 'accepted');
    assert.equal(callingSocket.callState(bens, 'y1'), 'finished');
    anna.emit('audio-call-end', { to: 'y1', channelName: annas });
    await sleep(80);
    // One conversation, one entry in the chat.
    assert.equal(savedMessages.filter((m) => m.room === 'x1_y1').length, 1);
});

test('a voice call crossing a video call rings, but is not answered by itself', async () => {
    const anna = await connect('x2');
    const ben = await connect('y2');
    anna.emit('video-call', { to: 'y2', channelName: 'x2-y2-v', isAudio: false });
    await once(ben, 'incoming-video-call');
    const closes = once(ben, 'audio-call-cancelled');
    const again = once(ben, 'incoming-video-call');
    ben.emit('audio-call', { to: 'x2', channelName: 'y2-x2-a', isAudio: true });
    assert.equal((await closes).channelName, 'y2-x2-a');
    const ring = await again;
    assert.equal(ring.channelName, 'x2-y2-v');
    assert.ok(!ring.crossed);
    anna.emit('video-call-cancel', { to: 'y2', channelName: 'x2-y2-v' });
    await sleep(60);
});

test('a crossed call that was hung up meanwhile does not ring again', async () => {
    const anna = await connect('x3');
    const ben = await connect('y3');
    anna.emit('audio-call', { to: 'y3', channelName: 'x3-y3-a', isAudio: true });
    await once(ben, 'incoming-audio-call');
    ben.emit('audio-call', { to: 'x3', channelName: 'y3-x3-b', isAudio: true });
    await once(ben, 'audio-call-cancelled');
    anna.emit('audio-call-cancel', { to: 'y3', channelName: 'x3-y3-a' });
    await noEvent(ben, 'incoming-audio-call', 400);
});

test('calling again after a restart replaces my unanswered call instead of saying busy', async () => {
    const before = await connect('x4');
    const callee = await connect('y4');
    before.emit('audio-call', { to: 'y4', channelName: 'x4-y4-1', isAudio: true });
    await once(callee, 'incoming-audio-call');
    before.close();
    const after = await connect('x4');
    const oldCloses = once(callee, 'audio-call-cancelled');
    const newRings = once(callee, 'incoming-audio-call');
    const busy = noEvent(after, 'audio-call-rejected', 300);
    after.emit('audio-call', { to: 'y4', channelName: 'x4-y4-2', isAudio: true });
    assert.equal((await oldCloses).channelName, 'x4-y4-1');
    assert.equal((await newRings).channelName, 'x4-y4-2');
    await busy;
    after.emit('audio-call-cancel', { to: 'y4', channelName: 'x4-y4-2' });
    await sleep(60);
});

test('someone else calling the callee still hears busy while they ring', async () => {
    const first = await connect('x5');
    const callee = await connect('y5');
    const other = await connect('z5');
    first.emit('audio-call', { to: 'y5', channelName: 'x5-y5', isAudio: true });
    await once(callee, 'incoming-audio-call');
    const rejected = once(other, 'audio-call-rejected');
    other.emit('audio-call', { to: 'y5', channelName: 'z5-y5', isAudio: true });
    assert.equal((await rejected).reason, 'busy');
    first.emit('audio-call-cancel', { to: 'y5', channelName: 'x5-y5' });
    await sleep(60);
});

/* ---------- people who are not in the call ------------------------------- */

test('nobody else can touch a running call, with or without its name', async () => {
    const caller = await connect('p1');
    const callee = await connect('q1');
    const stranger = await connect('stranger1');
    const channelName = 'p1-q1-t1';
    caller.emit('audio-call', { to: 'q1', channelName });
    await once(callee, 'incoming-audio-call');
    const accepted = [once(caller, 'call-accepted'), once(callee, 'call-accepted')];
    callee.emit('answer-call', { to: 'p1', channelName, isAudio: true });
    await Promise.all(accepted);

    const seen = [];
    [caller, callee, stranger].forEach((socket) => socket.onAny((event) => seen.push(event)));
    // The last name is one of the stranger's own: passed on, but not the channel of the call on screen.
    for (const name of [undefined, channelName, 'p1-q1-guess', 'stranger1-p1']) {
        for (const kind of ['audio', 'video']) {
            for (const what of ['end', 'cancel', 'reject']) stranger.emit(`${kind}-call-${what}`, { to: 'p1', channelName: name });
        }
        stranger.emit('answer-call', { to: 'p1', channelName: name, isAudio: true });
        stranger.emit('update-call-status', { to: 'p1', channelName: name, status: 'made up' });
        stranger.emit('call-transcript', { to: 'p1', channelName: name, text: 'made up' });
        stranger.emit('filter-video', { to: 'p1', channelName: name, filter: 'x' });
        stranger.emit('audio-call-cancel', { to: 'stranger1', channelName: name });
        await sleep(60);
        // Silence for a real name and for a wrong one: trying names tells nothing.
        if (name !== 'stranger1-p1') assert.deepEqual(seen, []);
    }
    assert.equal(callingSocket.callState(channelName, 'p1'), 'accepted');
    assert.equal(callingSocket.areInCall('q1', 'p1'), true);
    assert.equal(callingSocket.areInCall('q1', 'stranger1'), false);

    caller.emit('audio-call-end', { to: 'q1', channelName });
    await once(callee, 'audio-call-ended');
    assert.equal(callingSocket.callState(channelName, 'q1'), 'finished');
    assert.equal(callingSocket.callState(channelName, 'stranger1'), 'unknown');
});

test('a call goes to one person and is named after the two', async () => {
    const caller = await connect('p2');
    const callee = await connect('q2');
    const nothing = noEvent(callee, 'incoming-audio-call');
    callee.on('incoming-video-call', () => assert.fail('must not ring'));
    const before = pushes.length;
    io.sockets.sockets.get(callee.id).join('presence:official');
    caller.emit('audio-call', { to: 'presence:official', channelName: 'p2-presence:official-1' });
    caller.emit('audio-call', { to: 'q2', channelName: 'made-up' });
    caller.emit('audio-call', { to: 'q2', channelName: `p2-q2-${'x'.repeat(80)}` });
    caller.emit('audio-call', { to: ['q2'], channelName: 'p2-q2-1' });
    await nothing;
    assert.equal(pushes.length, before);
});

test('a blocked person does not learn that somebody is on the phone, and leaves nothing behind', async () => {
    const caller = await connect('p3');
    const callee = await connect('q3');
    const blockedOne = await connect('r3');
    caller.emit('audio-call', { to: 'q3', channelName: 'p3-q3-1' });
    await once(callee, 'incoming-audio-call');
    blocked.add('q3>r3');
    const before = [pushes.length, savedMessages.length];
    const answer = once(blockedOne, 'audio-call-rejected');
    blockedOne.emit('audio-call', { to: 'q3', channelName: 'r3-q3-1' });
    assert.equal((await answer).reason, 'declined');
    caller.emit('audio-call-reject', { to: 'q3', channelName: 'p3-q3-1' }); // only the person called declines
    callee.emit('audio-call-reject', { to: 'p3', channelName: 'p3-q3-1' });
    await once(caller, 'audio-call-rejected');
    // Hanging up before the block was looked up.
    blockedOne.emit('audio-call', { to: 'q3', channelName: 'r3-q3-2' });
    blockedOne.emit('audio-call-cancel', { to: 'q3', channelName: 'r3-q3-2' });
    await sleep(80);
    blocked.clear();
    assert.equal(pushes.length, before[0]);
    assert.deepEqual(savedMessages.slice(before[1]).map((m) => m.senderId), ['p3']);
});

test('no call when it is not known whether one blocked the other', async () => {
    const caller = await connect('p4');
    const callee = await connect('q4');
    const nothing = noEvent(callee, 'incoming-audio-call');
    const answer = once(caller, 'audio-call-rejected');
    blocksReadable = false;
    try {
        caller.emit('audio-call', { to: 'q4', channelName: 'p4-q4-1' });
        assert.equal((await answer).reason, 'failed');
        await nothing;
    } finally {
        blocksReadable = true;
    }
});

test('ringing the same person again and again ends after ten times in a minute', async () => {
    const caller = await connect('redialer');
    const callee = await connect('redialed');
    for (let i = 0; i < 10; i += 1) {
        const rings = once(callee, 'incoming-audio-call');
        caller.emit('audio-call', { to: 'redialed', channelName: `redialer-redialed-${i}` });
        await rings;
        caller.emit('audio-call-cancel', { to: 'redialed', channelName: `redialer-redialed-${i}` });
    }
    const nothing = noEvent(callee, 'incoming-audio-call');
    const refused = once(caller, 'audio-call-rejected');
    caller.emit('audio-call', { to: 'redialed', channelName: 'redialer-redialed-10' });
    const answer = await refused;
    assert.equal(answer.reason, 'busy');
    assert.match(answer.message, /wait a minute/);
    await nothing;
    // Others can still be reached.
    const other = await connect('bystander');
    caller.emit('audio-call', { to: 'bystander', channelName: 'redialer-bystander-1' });
    await once(other, 'incoming-audio-call');
    caller.emit('audio-call-cancel', { to: 'bystander', channelName: 'redialer-bystander-1' });
    await sleep(60);
});

test('events about a call this server does not know reach the other person, but not without end', async () => {
    const one = await connect('restarted1');
    const two = await connect('restarted2');
    let count = 0;
    two.on('call-transcript', () => { count += 1; });
    for (let i = 0; i < 320; i += 1) {
        one.emit('call-transcript', { to: 'restarted2', channelName: 'restarted1-restarted2-old', text: `word ${i}` });
    }
    for (let i = 0; i < 100 && count < 300; i += 1) await sleep(20);
    await sleep(100); // none more
    assert.equal(count, 300);
    // A call with a record is not limited this way.
    one.emit('audio-call', { to: 'restarted2', channelName: 'restarted1-restarted2-new' });
    await once(two, 'incoming-audio-call');
    const words = once(two, 'call-transcript');
    one.emit('call-transcript', { to: 'restarted2', channelName: 'restarted1-restarted2-new', text: 'hello' });
    assert.equal((await words).text, 'hello');
    one.emit('audio-call-cancel', { to: 'restarted2', channelName: 'restarted1-restarted2-new' });
    await sleep(60);
});
