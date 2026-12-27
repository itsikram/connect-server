// Call recording consent: real Socket.IO server + clients with the calling
// socket, database and pushes stubbed. Run: node --test sockets/callRecording.test.js
process.env.CALL_RECORD_ASK_TIMEOUT_MS = '300';
process.env.CALL_RECORD_START_TIMEOUT_MS = '400';
process.env.CALL_RECORD_GONE_GRACE_MS = '250';
process.env.CALL_RECORD_MIN_GAP_MS = '50';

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

// profile -> 'ask' | 'decline' (rows of the callrecordingprefs table)
const prefs = new Map();
stub('../utils/db', {
    populated: (row) => row,
    isValidId: (id) => /^[\w-]{1,40}$/.test(id),
    prisma: {
        profile: { findUnique: async ({ where }) => ({ id: where.id, fullName: `User ${where.id}`, profilePic: '' }) },
        block: { count: async () => 0 },
        message: { create: async ({ data }) => ({ ...data, id: 'm', parent: null }) },
        $executeRawUnsafe: async (sql, profile, mode) => {
            if (/^INSERT/.test(sql)) prefs.set(profile, mode);
            return 1;
        },
        $queryRawUnsafe: async (sql, profile) => (prefs.has(profile) ? [{ mode: prefs.get(profile) }] : []),
    },
});
stub('../utils/pushNotifications', { sendPushToProfile: async () => {} });
stub('../utils/webPush', { sendWebPushToProfile: async () => {} });
stub('../utils/ringtone', { getIncomingCallAlertForProfile: async () => ({ id: 1, webSrc: '/r.mp3' }) });

const callingSocket = require('./callingSocket');
const recordingPrefs = require('../utils/callRecordingPrefs');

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
        const handler = (data) => reject(new Error(`unexpected ${event} ${JSON.stringify(data)}`));
        socket.once(event, handler);
        setTimeout(() => {
            socket.off(event, handler);
            resolve();
        }, ms);
    });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An answered audio call between `a` and `b`.
let callCount = 0;
const answeredCall = async (a, b, { isAudio = true } = {}) => {
    callCount += 1;
    const caller = await connect(a);
    const callee = await connect(b);
    const channelName = `${a}-${b}-${callCount}`;
    const ring = once(callee, isAudio ? 'incoming-audio-call' : 'incoming-video-call');
    caller.emit(isAudio ? 'audio-call' : 'video-call', { to: b, channelName, isAudio });
    await ring;
    const accepted = once(caller, 'call-accepted');
    callee.emit('answer-call', { to: a, channelName, isAudio });
    await accepted;
    return { caller, callee, channelName };
};

// a asks b and b allows: returns the request id.
const askAndAllow = async (asker, askerId, other, otherId, channelName, kind = 'audio') => {
    const asked = once(asker, 'call-record-asked');
    const prompt = once(other, 'call-record-request');
    asker.emit('call-record-request', { to: otherId, channelName, kind });
    const [{ requestId }, request] = await Promise.all([asked, prompt]);
    assert.equal(request.requestId, requestId);
    const answer = once(asker, 'call-record-response');
    other.emit('call-record-answer', { to: askerId, channelName, requestId, allow: true });
    assert.equal((await answer).allowed, true);
    return requestId;
};

test('ask, allow, record: the other side sees the badge start and stop', async () => {
    const { caller, callee, channelName } = await answeredCall('ra1', 'rb1', { isAudio: false });

    const asked = once(caller, 'call-record-asked');
    const prompt = once(callee, 'call-record-request');
    caller.emit('call-record-request', { to: 'rb1', channelName, kind: 'video' });
    const [{ requestId }, request] = await Promise.all([asked, prompt]);
    assert.ok(requestId);
    assert.deepEqual(
        { from: request.from, channelName: request.channelName, kind: request.kind, name: request.name },
        { from: 'ra1', channelName, kind: 'video', name: 'User ra1' },
    );

    // Not recording until the recorder says it started.
    const response = once(caller, 'call-record-response');
    await Promise.all([
        noEvent(callee, 'call-record-state', 150),
        callee.emit('call-record-answer', { to: 'ra1', channelName, requestId: request.requestId, allow: true }),
    ]);
    const res = await response;
    assert.equal(res.allowed, true);
    assert.equal(res.requestId, requestId);

    const badge = once(callee, 'call-record-state');
    caller.emit('call-record-state', { to: 'rb1', channelName, requestId, state: 'started' });
    const started = await badge;
    assert.equal(started.state, 'started');
    assert.equal(started.by, 'ra1');
    assert.equal(started.kind, 'video');

    const stopped = once(callee, 'call-record-state');
    caller.emit('call-record-state', { to: 'rb1', channelName, requestId, state: 'stopped' });
    assert.equal((await stopped).state, 'stopped');

    // Starting again needs a new Allow.
    await Promise.all([
        noEvent(callee, 'call-record-state'),
        caller.emit('call-record-state', { to: 'rb1', channelName, requestId, state: 'started' }),
    ]);
});

test('decline: the asker hears "declined" and cannot start anyway', async () => {
    const { caller, callee, channelName } = await answeredCall('ra2', 'rb2');
    const prompt = once(callee, 'call-record-request');
    const asked = once(caller, 'call-record-asked');
    caller.emit('call-record-request', { to: 'rb2', channelName, kind: 'audio' });
    const [{ requestId }] = await Promise.all([asked, prompt]);
    const response = once(caller, 'call-record-response');
    callee.emit('call-record-answer', { to: 'ra2', channelName, requestId, allow: false });
    const res = await response;
    assert.equal(res.allowed, false);
    assert.equal(res.reason, 'declined');
    await Promise.all([
        noEvent(callee, 'call-record-state'),
        caller.emit('call-record-state', { to: 'rb2', channelName, requestId, state: 'started' }),
    ]);
});

test('the callee can ask too; their answer must come from the caller', async () => {
    const { caller, callee, channelName } = await answeredCall('ra3', 'rb3');
    const requestId = await askAndAllow(callee, 'rb3', caller, 'ra3', channelName);
    const badge = once(caller, 'call-record-state');
    callee.emit('call-record-state', { to: 'ra3', channelName, requestId, state: 'started' });
    assert.equal((await badge).by, 'rb3');
});

test('a stranger cannot ask, answer, start or sync someone else\'s call', async () => {
    const { caller, callee, channelName } = await answeredCall('ra4', 'rb4');
    const stranger = await connect('rx4');

    // Asking about a call it is not in.
    const refused = once(stranger, 'call-record-response');
    await Promise.all([
        noEvent(callee, 'call-record-request'),
        stranger.emit('call-record-request', { to: 'rb4', channelName, kind: 'audio' }),
    ]);
    assert.equal((await refused).reason, 'no-call');

    // Answering the caller's real question in the callee's place.
    const asked = once(caller, 'call-record-asked');
    const prompt = once(callee, 'call-record-request');
    caller.emit('call-record-request', { to: 'rb4', channelName, kind: 'audio' });
    const [{ requestId }] = await Promise.all([asked, prompt]);
    // Watched for less than the time the question stays open (300 ms here):
    // with an equal wait, the question's own "timeout" answer arrived inside
    // the watch on a slower machine and failed the test.
    await Promise.all([
        noEvent(caller, 'call-record-response', 150),
        stranger.emit('call-record-answer', { to: 'ra4', channelName, requestId, allow: true }),
    ]);
    // Claiming the caller's recording started.
    await Promise.all([
        noEvent(callee, 'call-record-state'),
        stranger.emit('call-record-state', { to: 'rb4', channelName, requestId, state: 'started' }),
        stranger.emit('call-record-sync', { to: 'rb4', channelName }),
    ]);
    await Promise.all([
        noEvent(stranger, 'call-record-state'),
        stranger.emit('call-record-sync', { to: 'ra4', channelName }),
    ]);
    // The caller cannot answer its own question either.
    await Promise.all([
        noEvent(caller, 'call-record-response'),
        caller.emit('call-record-answer', { to: 'rb4', channelName, requestId, allow: true }),
    ]);
});

test('no recording questions while the call is still ringing', async () => {
    const caller = await connect('ra5');
    const callee = await connect('rb5');
    const channelName = 'ra5-rb5-ringing';
    const ring = once(callee, 'incoming-audio-call');
    caller.emit('audio-call', { to: 'rb5', channelName, isAudio: true });
    await ring;
    const refused = once(caller, 'call-record-response');
    await Promise.all([
        noEvent(callee, 'call-record-request'),
        caller.emit('call-record-request', { to: 'rb5', channelName, kind: 'audio' }),
    ]);
    assert.equal((await refused).reason, 'no-call');
    caller.emit('audio-call-cancel', { to: 'rb5', channelName });
});

test('"Always decline": the server says no without asking', async () => {
    await recordingPrefs.setRecordingMode('rb6', 'decline');
    const { caller, callee, channelName } = await answeredCall('ra6', 'rb6');
    const response = once(caller, 'call-record-response');
    await Promise.all([
        noEvent(callee, 'call-record-request'),
        caller.emit('call-record-request', { to: 'rb6', channelName, kind: 'audio' }),
    ]);
    const res = await response;
    assert.equal(res.allowed, false);
    assert.equal(res.reason, 'auto-declined');
    await recordingPrefs.setRecordingMode('rb6', 'ask');
});

test('an unanswered question times out on both sides', async () => {
    const { caller, callee, channelName } = await answeredCall('ra7', 'rb7');
    const prompt = once(callee, 'call-record-request');
    caller.emit('call-record-request', { to: 'rb7', channelName, kind: 'audio' });
    const { requestId } = await prompt;
    const [res, gone] = await Promise.all([
        once(caller, 'call-record-response'),
        once(callee, 'call-record-cancelled'),
    ]);
    assert.equal(res.reason, 'timeout');
    assert.equal(gone.requestId, requestId);
    // Too late now.
    await Promise.all([
        noEvent(caller, 'call-record-response'),
        callee.emit('call-record-answer', { to: 'ra7', channelName, requestId, allow: true }),
    ]);
});

test('the asker cancels: the prompt goes away', async () => {
    const { caller, callee, channelName } = await answeredCall('ra8', 'rb8');
    const asked = once(caller, 'call-record-asked');
    caller.emit('call-record-request', { to: 'rb8', channelName, kind: 'audio' });
    const { requestId } = await asked;
    const gone = once(callee, 'call-record-cancelled');
    caller.emit('call-record-cancel', { to: 'rb8', channelName, requestId });
    assert.equal((await gone).reason, 'cancelled');
});

test('answering on one device closes the question on the other device', async () => {
    const { caller, callee, channelName } = await answeredCall('ra9', 'rb9');
    const calleeWeb = await connect('rb9');
    const promptPhone = once(callee, 'call-record-request');
    const promptWeb = once(calleeWeb, 'call-record-request');
    caller.emit('call-record-request', { to: 'rb9', channelName, kind: 'audio' });
    const [{ requestId }] = await Promise.all([promptPhone, promptWeb]);
    const closed = once(calleeWeb, 'call-record-cancelled');
    callee.emit('call-record-answer', { to: 'ra9', channelName, requestId, allow: true });
    assert.equal((await closed).reason, 'answered_elsewhere');
});

test('the recorder going offline ends the badge after the grace time; coming back keeps it', async () => {
    const { caller, callee, channelName } = await answeredCall('ra10', 'rb10');
    const requestId = await askAndAllow(caller, 'ra10', callee, 'rb10', channelName);
    const badge = once(callee, 'call-record-state');
    caller.emit('call-record-state', { to: 'rb10', channelName, requestId, state: 'started' });
    await badge;

    // Reconnects in time and says it is still recording: no stop.
    caller.disconnect();
    const again = await connect('ra10');
    again.emit('call-record-state', { to: 'rb10', channelName, requestId, state: 'started' });
    await noEvent(callee, 'call-record-state', 400);

    // Gone for good.
    const stopped = once(callee, 'call-record-state', 1500);
    again.disconnect();
    const res = await stopped;
    assert.equal(res.state, 'stopped');
    assert.equal(res.reason, 'recorder-offline');
});

test('sync after a reconnect: the other side learns a recording is on, and an open question', async () => {
    const { caller, callee, channelName } = await answeredCall('ra11', 'rb11');
    const requestId = await askAndAllow(caller, 'ra11', callee, 'rb11', channelName);
    caller.emit('call-record-state', { to: 'rb11', channelName, requestId, state: 'started' });
    await sleep(100);
    const fresh = await connect('rb11');
    const state = once(fresh, 'call-record-state');
    fresh.emit('call-record-sync', { to: 'ra11', channelName });
    const res = await state;
    assert.equal(res.state, 'started');
    assert.equal(res.by, 'ra11');
    assert.equal(res.sync, true);
});

test('a second recording waits until the first one stops; asking is rate limited', async () => {
    const { caller, callee, channelName } = await answeredCall('ra12', 'rb12');
    const requestId = await askAndAllow(caller, 'ra12', callee, 'rb12', channelName);
    caller.emit('call-record-state', { to: 'rb12', channelName, requestId, state: 'started' });
    await sleep(80);
    const refused = once(callee, 'call-record-response');
    callee.emit('call-record-request', { to: 'ra12', channelName, kind: 'audio' });
    assert.equal((await refused).reason, 'other-recording');
    caller.emit('call-record-state', { to: 'rb12', channelName, requestId, state: 'stopped' });
    await sleep(80);

    // Six questions in one call at most.
    const responses = [];
    callee.on('call-record-response', (res) => responses.push(res));
    for (let i = 0; i < 6; i += 1) {
        const asked = once(callee, 'call-record-asked');
        callee.emit('call-record-request', { to: 'ra12', channelName, kind: 'audio' });
        const { requestId: id } = await asked;
        caller.emit('call-record-answer', { to: 'rb12', channelName, requestId: id, allow: false });
        await sleep(70);
    }
    callee.emit('call-record-request', { to: 'ra12', channelName, kind: 'audio' });
    await sleep(150);
    assert.deepEqual(responses.map((r) => r.reason), ['declined', 'declined', 'declined', 'declined', 'declined', 'declined', 'too-many']);
});

test('the call ending ends its recording', async () => {
    const { caller, callee, channelName } = await answeredCall('ra13', 'rb13');
    const requestId = await askAndAllow(caller, 'ra13', callee, 'rb13', channelName);
    caller.emit('call-record-state', { to: 'rb13', channelName, requestId, state: 'started' });
    await sleep(80);
    const ended = once(callee, 'audio-call-ended');
    caller.emit('audio-call-end', { to: 'rb13', channelName });
    await ended;
    await Promise.all([
        noEvent(callee, 'call-record-state'),
        caller.emit('call-record-state', { to: 'rb13', channelName, requestId, state: 'started' }),
    ]);
});
