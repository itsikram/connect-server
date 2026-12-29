// End-to-end tests for walkie-talkie signalling: real Socket.IO server +
// clients, database stubbed. Run: node --test sockets/walkieSocket.test.js
process.env.WALKIE_FLOOR_MAX_MS = '300';
// No pause at all: with 1 ms a quick machine sends two invites in the same
// millisecond, the second is dropped and five tests fail (0 would mean the default).
process.env.WALKIE_INVITE_REPEAT_MS = '-1';
process.env.WALKIE_PUSH_REPEAT_MS = '-1';
process.env.WALKIE_RINGS_PER_MINUTE = '60';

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
// a <-> b and a <-> c are connects; b and c are not.
const CONNECTS = new Set(['a:b', 'b:a', 'a:c', 'c:a']);
const BLOCKED = new Set();
const pushes = [];
let dbDelayMs = 0; // how long the connects check takes
stub('../utils/db', {
    prisma: {
        profileConnect: {
            count: async ({ where }) => {
                if (dbDelayMs) await new Promise((resolve) => setTimeout(resolve, dbDelayMs));
                return CONNECTS.has(`${where.profile}:${where.connect}`) ? 1 : 0;
            },
        },
        block: { count: async ({ where }) => where.OR.filter((row) => BLOCKED.has(`${row.profile}:${row.blocked}`)).length },
        profile: { findUnique: async ({ where }) => ({ id: where.id, fullName: `User ${where.id}`, profilePic: 'p.png' }) },
    },
});
stub('../utils/pushNotifications', { sendWalkieInvitePush: async (id, n) => { pushes.push({ id, n }); } });
// The memory of first joins: "profile:peer" -> Auto join on/off.
const JOINS = new Map();
stub('../utils/walkieJoinStore', {
    isAutoJoin: async (profile, peer) => JOINS.get(`${profile}:${peer}`) === true,
    rememberJoin: async (profile, peer) => {
        const key = `${profile}:${peer}`;
        if (!JOINS.has(key)) JOINS.set(key, true);
        return JOINS.get(key);
    },
    setAutoJoin: async (profile, peer, on) => { JOINS.set(`${profile}:${peer}`, Boolean(on)); return Boolean(on); },
});
// Who is looking at Connect right now (they get no push).
const FOCUSED = new Set();
stub('./presence', { isProfileFocused: (id) => FOCUSED.has(String(id)) });

const walkieSocket = require('./walkieSocket');

let io;
let url;
const clients = [];

test.before(async () => {
    const server = http.createServer();
    io = new Server(server);
    io.on('connection', (socket) => {
        const profileId = socket.handshake.query.profile;
        socket.join(String(profileId));
        walkieSocket(io, socket, profileId);
        // Lets a test wait until the server has handled what a socket sent.
        socket.on('test:ping', (ack) => { if (typeof ack === 'function') ack(); });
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

const once = (socket, event, ms = 2000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), ms);
    socket.once(event, (data) => { clearTimeout(timer); resolve(data); });
});
const never = (socket, event, ms = 150) => new Promise((resolve, reject) => {
    const handler = (data) => reject(new Error(`unexpected ${event}: ${JSON.stringify(data)}`));
    socket.once(event, handler);
    setTimeout(() => { socket.off(event, handler); resolve(); }, ms);
});
const close = (...sockets) => sockets.forEach((s) => s.close());

test('join, invite, peer-joined, signal relay, floor and audio relay', async () => {
    const a = await connect('a');
    const b = await connect('b');

    const invited = once(b, 'walkie:invite');
    a.emit('walkie:join', { peerId: 'b' });
    const joinedA = await once(a, 'walkie:joined');
    assert.equal(joinedA.peerId, 'b');
    assert.equal(joinedA.selfId, a.id);
    assert.deepEqual(joinedA.members, []);
    assert.equal(joinedA.peerOnline, true);
    assert.ok(joinedA.iceServers.length >= 1);
    const invite = await invited;
    assert.equal(invite.from, 'a');
    assert.equal(invite.fromName, 'User a');

    const peerJoined = once(a, 'walkie:peer-joined');
    b.emit('walkie:join', { peerId: 'a' });
    const joinedB = await once(b, 'walkie:joined');
    assert.equal(joinedB.channel, joinedA.channel);
    assert.deepEqual(joinedB.members, [{ socketId: a.id, profileId: 'a' }]);
    assert.deepEqual(await peerJoined, { channel: joinedA.channel, socketId: b.id, profileId: 'b' });

    const signal = once(b, 'walkie:signal');
    a.emit('walkie:signal', { to: b.id, data: { type: 'offer', sdp: 'x' } });
    assert.deepEqual(await signal, { from: a.id, profileId: 'a', data: { type: 'offer', sdp: 'x' } });

    // Floor: a talks, b is refused until a lets go.
    const floorB = once(b, 'walkie:floor');
    a.emit('walkie:talk', { talking: true });
    assert.equal((await floorB).holder, a.id);
    const denied = once(b, 'walkie:floor-denied');
    b.emit('walkie:talk', { talking: true });
    assert.equal((await denied).holderProfileId, 'a');

    // Audio relay only from the holder, only to listed members.
    const audio = once(b, 'walkie:audio');
    a.emit('walkie:audio', { to: [b.id], seq: 7, data: 'AAAA' });
    assert.deepEqual(await audio, { from: a.id, profileId: 'a', seq: 7, data: 'AAAA' });
    const notRelayed = never(a, 'walkie:audio');
    b.emit('walkie:audio', { to: [a.id], seq: 1, data: 'BBBB' });
    await notRelayed;

    const released = once(b, 'walkie:floor');
    a.emit('walkie:talk', { talking: false });
    assert.equal((await released).holder, null);

    // The floor times out if the release never comes.
    a.emit('walkie:talk', { talking: true });
    assert.equal((await once(b, 'walkie:floor')).holder, a.id);
    assert.equal((await once(b, 'walkie:floor', 1000)).holder, null);

    const left = once(b, 'walkie:peer-left');
    a.emit('walkie:leave');
    assert.equal((await left).socketId, a.id);
    close(a, b);
});

test('non-connects and self are refused', async () => {
    const b = await connect('b');
    b.emit('walkie:join', { peerId: 'c' });
    assert.equal((await once(b, 'walkie:error')).code, 'not_connected');
    b.emit('walkie:join', { peerId: 'b' });
    assert.equal((await once(b, 'walkie:error')).code, 'invalid');
    close(b);
});

test('a connect who was blocked is refused, in either direction', async () => {
    const a = await connect('a');
    const c = await connect('c');
    BLOCKED.add('a:c');
    a.emit('walkie:join', { peerId: 'c' });
    assert.equal((await once(a, 'walkie:error')).code, 'not_connected');
    c.emit('walkie:join', { peerId: 'a' });
    assert.equal((await once(c, 'walkie:error')).code, 'not_connected');
    BLOCKED.clear();
    close(a, c);
});

test('a block during a session ends it at the next press', async () => {
    const a = await connect('a');
    const b = await connect('b');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    const peerJoined = once(a, 'walkie:peer-joined');
    b.emit('walkie:join', { peerId: 'a' });
    await peerJoined;
    BLOCKED.add('b:a');
    try {
        const all = Promise.all([once(a, 'walkie:peer-left'), once(a, 'walkie:error'), once(b, 'walkie:peer-left'), once(b, 'walkie:error')]);
        a.emit('walkie:talk', { talking: true });
        const [aLeft, aError, bLeft, bError] = await all;
        assert.deepEqual([aLeft.socketId, bLeft.socketId], [b.id, a.id]);
        assert.deepEqual([aError.code, bError.code], ['not_connected', 'not_connected']);
        assert.equal(walkieSocket.channels.size, 0);
        const quiet = never(b, 'walkie:audio');
        a.emit('walkie:audio', { to: [b.id], seq: 1, data: 'AAAA' });
        await quiet;
    } finally {
        BLOCKED.clear();
    }
    // Afterwards both can talk again.
    const again = once(a, 'walkie:joined');
    a.emit('walkie:join', { peerId: 'b' });
    assert.deepEqual((await again).members, []);
    close(a, b);
});

test('somebody who was blocked while waiting alone does not ring any more', async () => {
    for (let i = 0; i < 100 && walkieSocket.channels.size; i += 1) await new Promise((r) => setTimeout(r, 20));
    const a = await connect('a');
    a.emit('walkie:join', { peerId: 'c' });
    await once(a, 'walkie:joined');
    await new Promise((r) => setTimeout(r, 50));
    BLOCKED.add('c:a');
    try {
        const c = await connect('c');
        await never(c, 'walkie:invite');
        const quiet = never(c, 'walkie:invite');
        const error = once(a, 'walkie:error');
        a.emit('walkie:talk', { talking: true });
        assert.equal((await error).code, 'not_connected');
        await quiet;
        close(a, c);
    } finally {
        BLOCKED.clear();
    }
});

test('signals to sockets outside the channel are dropped', async () => {
    const a = await connect('a');
    const c = await connect('c');
    const b = await connect('b');
    a.emit('walkie:join', { peerId: 'c' });
    await once(a, 'walkie:joined');
    const dropped = never(b, 'walkie:signal');
    a.emit('walkie:signal', { to: b.id, data: { type: 'offer' } });
    await dropped;
    close(a, b, c);
});

test('offline peer gets a push, then the invite when they connect', async () => {
    pushes.length = 0;
    const a = await connect('a');
    a.emit('walkie:join', { peerId: 'c' });
    const joined = await once(a, 'walkie:joined');
    assert.equal(joined.peerOnline, false);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].id, 'c');
    assert.equal(pushes[0].n.fromId, 'a');
    assert.equal(pushes[0].n.autoJoin, false);

    const c = connectClient(url, { query: { profile: 'c' }, transports: ['websocket'], forceNew: true });
    clients.push(c);
    const invite = await once(c, 'walkie:invite');
    assert.equal(invite.from, 'a');

    // Inviter leaves: the popup is withdrawn.
    const cancel = once(c, 'walkie:invite-cancel');
    a.close();
    assert.equal((await cancel).from, 'a');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(walkieSocket.channels.has(joined.channel), false);
    close(c);
});

test('decline tells the inviter', async () => {
    const a = await connect('a');
    const b = await connect('b');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    await once(b, 'walkie:invite');
    const declined = once(a, 'walkie:declined');
    b.emit('walkie:decline', { to: 'a' });
    assert.equal((await declined).from, 'b');
    close(a, b);
});

test('a leave sent while the join is still being checked leaves nobody behind', async () => {
    const a = await connect('a');
    const b = await connect('b');
    dbDelayMs = 80;
    try {
        a.emit('walkie:join', { peerId: 'b' });
        a.emit('walkie:leave', {});
        await Promise.all([never(a, 'walkie:joined', 250), never(b, 'walkie:invite', 250)]);
        assert.equal(walkieSocket.channels.has(walkieSocket.channelIdOf('a', 'b')), false);

        // A join with someone else sent meanwhile wins over the first one.
        const c = await connect('c');
        const joined = once(a, 'walkie:joined');
        a.emit('walkie:join', { peerId: 'b' });
        a.emit('walkie:join', { peerId: 'c' });
        assert.equal((await joined).peerId, 'c');
        await never(a, 'walkie:joined', 200);
        assert.equal(walkieSocket.channels.has(walkieSocket.channelIdOf('a', 'b')), false);
        close(c);
    } finally {
        dbDelayMs = 0;
        close(a, b);
    }
});

test('a device that joins again makes the others start a new link to it', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const aJoined = once(a, 'walkie:joined');
    a.emit('walkie:join', { peerId: 'b' });
    await aJoined;
    const bJoined = once(b, 'walkie:joined');
    b.emit('walkie:join', { peerId: 'a' });
    await bJoined;
    await once(a, 'walkie:peer-joined').catch(() => {});

    // b's page reloaded on the same socket: it joins again.
    const order = [];
    a.on('walkie:peer-left', (p) => order.push(['left', p.socketId]));
    a.on('walkie:peer-joined', (p) => order.push(['joined', p.socketId]));
    const again = once(b, 'walkie:joined');
    b.emit('walkie:join', { peerId: 'a' });
    assert.deepEqual((await again).members.map((m) => m.socketId), [a.id]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(order, [['left', b.id], ['joined', b.id]]);
    assert.equal(walkieSocket.channels.get(walkieSocket.channelIdOf('a', 'b')).members.size, 2);
    close(a, b);
});

test('ICE servers come from the environment', () => {
    process.env.WALKIE_TURN_URL = 'turn:turn.example.com:3478';
    process.env.WALKIE_TURN_USERNAME = 'u';
    process.env.WALKIE_TURN_CREDENTIAL = 'p';
    const list = walkieSocket.iceServers();
    assert.equal(list.length, 2);
    assert.deepEqual(list[1], { urls: ['turn:turn.example.com:3478'], username: 'u', credential: 'p' });
    process.env.WALKIE_ICE_SERVERS = '[{"urls":"stun:x"}]';
    assert.deepEqual(walkieSocket.iceServers(), [{ urls: 'stun:x' }]);
    delete process.env.WALKIE_ICE_SERVERS;
    delete process.env.WALKIE_TURN_URL;
});

// ---- Auto join ---------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Waits until the server has handled everything each open socket sent (events
// of one socket are handled in order, so one round trip each is enough) and
// every socket has what the server sent it, then a little longer. A fixed
// wait alone failed on a busy GitHub runner: a "leave" was handled after the
// next step's "join", so the invite never came.
const settle = async (ms = 60) => {
    await Promise.all(clients.filter((c) => c.connected).map((c) => new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        c.emit('test:ping', () => { clearTimeout(timer); resolve(); });
    })));
    await sleep(ms);
};
// Also waits until the sockets the test before closed are gone from the server.
const reset = async () => {
    for (let i = 0; i < 100 && walkieSocket.channels.size; i += 1) await sleep(20);
    JOINS.clear();
    FOCUSED.clear();
    pushes.length = 0;
};
// a opens with b, b taps Join; both leave. Afterwards both have joined before.
// a opens with b; resolves with b's invite (listened for before it is sent).
const openAB = async (a, b) => {
    const invited = once(b, 'walkie:invite');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    return invited;
};
const firstSession = async (a, b) => {
    const invite = await openAB(a, b);
    b.emit('walkie:join', { peerId: 'a' });
    await once(b, 'walkie:joined');
    a.emit('walkie:leave', {});
    b.emit('walkie:leave', {});
    await settle();
    return invite;
};

test('first time people are asked; after the first join the invite says autoJoin', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    const first = await firstSession(a, b);
    assert.equal(first.autoJoin, false);
    assert.equal(JOINS.get('b:a'), true);
    assert.equal(JOINS.get('a:b'), true);

    // A new session: b's device may join by itself, and is let in.
    const invited = once(b, 'walkie:invite');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    assert.equal((await invited).autoJoin, true);
    const peerJoined = once(a, 'walkie:peer-joined');
    b.emit('walkie:join', { peerId: 'a', auto: true });
    const joined = await once(b, 'walkie:joined');
    assert.equal(joined.autoJoin, true);
    assert.equal((await peerJoined).profileId, 'b');
    close(a, b);
});

test('joining by itself is never remembered as a choice and is refused for first time people', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    // b never joined with a: a device claiming "auto" is turned away.
    const denied = once(b, 'walkie:auto-denied');
    b.emit('walkie:join', { peerId: 'a', auto: true });
    assert.deepEqual(await denied, { peerId: 'a', reason: 'off' });
    assert.equal(JOINS.has('b:a'), false);
    assert.equal(walkieSocket.channels.get(walkieSocket.channelIdOf('a', 'b')).members.size, 1);
    close(a, b);
});

test('the other side cannot turn Auto join on for me', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    // a opens with b many times and sets its own switch: b's stays untouched.
    const invite = await openAB(a, b);
    a.emit('walkie:auto-join', { peerId: 'b', on: true });
    await once(a, 'walkie:auto-join');
    assert.equal(JOINS.has('b:a'), false);
    assert.equal(invite.autoJoin, false);
    a.emit('walkie:leave', {});
    await settle();
    assert.equal((await openAB(a, b)).autoJoin, false);
    close(a, b);
});

test('someone who left is not pulled back into the same session, a new session joins again', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    await firstSession(a, b);

    await openAB(a, b);
    b.emit('walkie:join', { peerId: 'a', auto: true });
    await once(b, 'walkie:joined');

    // b leaves; a presses talk again: b is asked, not pulled in.
    b.emit('walkie:leave', {});
    await settle();
    const again = once(b, 'walkie:invite');
    a.emit('walkie:talk', { talking: true });
    assert.equal((await again).autoJoin, false);
    const denied = once(b, 'walkie:auto-denied');
    b.emit('walkie:join', { peerId: 'a', auto: true });
    assert.equal((await denied).reason, 'left');
    a.emit('walkie:talk', { talking: false });

    // b may still come back by choice.
    b.emit('walkie:join', { peerId: 'a' });
    await once(b, 'walkie:joined');

    // Everyone leaves: the next session joins by itself again.
    a.emit('walkie:leave', {});
    b.emit('walkie:leave', {});
    await settle();
    const fresh = once(b, 'walkie:invite');
    a.emit('walkie:join', { peerId: 'b' });
    assert.equal((await fresh).autoJoin, true);
    close(a, b);
});

test('a lost connection or a quiet ending is not a choice to leave', async () => {
    await reset();
    const a = await connect('a');
    let b = await connect('b');
    await firstSession(a, b);
    await openAB(a, b);
    b.emit('walkie:join', { peerId: 'a', auto: true });
    await once(b, 'walkie:joined');
    b.emit('walkie:leave', { idle: true });
    await settle();
    let again = once(b, 'walkie:invite');
    a.emit('walkie:talk', { talking: true });
    assert.equal((await again).autoJoin, true);
    a.emit('walkie:talk', { talking: false });
    b.emit('walkie:join', { peerId: 'a', auto: true });
    await once(b, 'walkie:joined');
    b.close();
    await settle();
    b = connectClient(url, { query: { profile: 'b' }, transports: ['websocket'], forceNew: true });
    clients.push(b);
    assert.equal((await once(b, 'walkie:invite')).autoJoin, true);
    close(a, b);
});

test('"Not now" holds for the session', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    await firstSession(a, b);
    await openAB(a, b);
    b.emit('walkie:decline', { to: 'a' });
    await once(a, 'walkie:declined');
    const again = once(b, 'walkie:invite');
    a.emit('walkie:talk', { talking: true });
    assert.equal((await again).autoJoin, false);
    close(a, b);
});

test('the switch turns Auto join off and on, for my devices only', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    const b2 = await connect('b');
    await firstSession(a, b);
    const told = once(b2, 'walkie:auto-join');
    b.emit('walkie:auto-join', { peerId: 'a', on: false });
    assert.deepEqual(await told, { peerId: 'a', on: false });
    await never(a, 'walkie:auto-join', 80);

    const invited = once(b, 'walkie:invite');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    assert.equal((await invited).autoJoin, false);
    const denied = once(b, 'walkie:auto-denied');
    b.emit('walkie:join', { peerId: 'a', auto: true });
    assert.equal((await denied).reason, 'off');
    // Joining by choice does not switch it back on.
    b.emit('walkie:join', { peerId: 'a' });
    assert.equal((await once(b, 'walkie:joined')).autoJoin, false);
    assert.equal(JOINS.get('b:a'), false);

    // Not connects: the switch is ignored.
    b.emit('walkie:auto-join', { peerId: 'c', on: true });
    await settle();
    assert.equal(JOINS.has('b:c'), false);
    close(a, b, b2);
});

test('only one device of a person joins by itself', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    const b2 = await connect('b');
    await firstSession(a, b);
    const second = once(b2, 'walkie:invite');
    await openAB(a, b);
    await second;
    const cancelled = once(b2, 'walkie:invite-cancel');
    b.emit('walkie:join', { peerId: 'a', auto: true });
    await once(b, 'walkie:joined');
    await cancelled;
    const denied = once(b2, 'walkie:auto-denied');
    b2.emit('walkie:join', { peerId: 'a', auto: true });
    assert.equal((await denied).reason, 'elsewhere');
    // By choice a second device may still join (as before).
    b2.emit('walkie:join', { peerId: 'a' });
    await once(b2, 'walkie:joined');
    close(a, b, b2);
});

test('joining by itself needs a live session, connects and no block', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    await firstSession(a, b);
    // Nobody is there: nothing to join.
    const ended = once(b, 'walkie:auto-denied');
    b.emit('walkie:join', { peerId: 'a', auto: true });
    assert.equal((await ended).reason, 'ended');
    assert.equal(walkieSocket.channels.has(walkieSocket.channelIdOf('a', 'b')), false);

    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    BLOCKED.add('b:a');
    try {
        b.emit('walkie:join', { peerId: 'a', auto: true });
        assert.equal((await once(b, 'walkie:error')).code, 'not_connected');
    } finally {
        BLOCKED.clear();
    }
    CONNECTS.delete('b:a');
    try {
        b.emit('walkie:join', { peerId: 'a', auto: true });
        assert.equal((await once(b, 'walkie:error')).code, 'not_connected');
    } finally {
        CONNECTS.add('b:a');
    }
    close(a, b);
});

test('push: sent when they are not looking at Connect, with the autoJoin flag; not when they are', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    await firstSession(a, b);
    pushes.length = 0;

    // Connected but in the background: push, saying it may join by itself.
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    await settle();
    assert.equal(pushes.length, 1);
    assert.deepEqual([pushes[0].id, pushes[0].n.fromId, pushes[0].n.autoJoin], ['b', 'a', true]);
    a.emit('walkie:leave', {});
    await settle();

    // Looking at Connect: the socket invite is enough.
    pushes.length = 0;
    FOCUSED.add('b');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    await settle();
    assert.equal(pushes.length, 0);
    close(a, b);
});

test('the first words are kept for a device that is still joining', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    await firstSession(a, b);
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    a.emit('walkie:talk', { talking: true });
    await once(a, 'walkie:floor');
    a.emit('walkie:audio', { to: [], seq: 1, data: 'AAAA', early: true });
    a.emit('walkie:audio', { to: [], seq: 2, data: 'BBBB', early: true });
    await settle();

    const got = [];
    b.on('walkie:audio', (p) => got.push(p));
    b.emit('walkie:join', { peerId: 'a', auto: true, backlog: true, relayOnly: true });
    const joined = await once(b, 'walkie:joined');
    assert.equal(joined.holder, a.id);
    await settle();
    assert.deepEqual(got.map((p) => [p.seq, p.data, p.backlog, p.last]), [[1, 'AAAA', true, false], [2, 'BBBB', true, true]]);
    assert.equal(got[0].from, a.id);
    // Given once only, and a relay-only device is announced as such.
    assert.equal(walkieSocket.channels.get(joined.channel).early.length, 0);
    assert.deepEqual(walkieSocket.channels.get(joined.channel).relayOnly.has(b.id), true);

    // With a listener present, "early" chunks are not kept.
    a.emit('walkie:audio', { to: [], seq: 3, data: 'CCCC', early: true });
    await settle();
    assert.equal(walkieSocket.channels.get(joined.channel).early.length, 0);
    close(a, b);
});

test('a relay-only device is announced to the others; old clients see the same events as before', async () => {
    await reset();
    const a = await connect('a');
    const b = await connect('b');
    a.emit('walkie:join', { peerId: 'b' });
    await once(a, 'walkie:joined');
    const peerJoined = once(a, 'walkie:peer-joined');
    b.emit('walkie:join', { peerId: 'a', relayOnly: true });
    const joined = await once(b, 'walkie:joined');
    assert.deepEqual(await peerJoined, { channel: joined.channel, socketId: b.id, profileId: 'b', relayOnly: true });
    // A device without the words-kept feature gets none of them in a burst.
    b.emit('walkie:leave', {});
    await settle();
    a.emit('walkie:talk', { talking: true });
    await once(a, 'walkie:floor');
    a.emit('walkie:audio', { to: [], seq: 1, data: 'AAAA', early: true });
    await settle();
    const none = never(b, 'walkie:audio', 150);
    b.emit('walkie:join', { peerId: 'a' });
    await once(b, 'walkie:joined');
    await none;
    close(a, b);
});

test('closing and opening the channel again and again rings a limited number of times', async () => {
    await reset();
    const a = await connect('a');
    const c = await connect('c');
    let rang = 0;
    c.on('walkie:invite', () => { rang += 1; });
    for (let i = 0; i < 75; i += 1) {
        a.emit('walkie:join', { peerId: 'c' });
        await once(a, 'walkie:joined'); // the channel itself still opens
        await new Promise((r) => setTimeout(r, 5));
        a.emit('walkie:leave', {});
    }
    await settle();
    assert.ok(rang > 20 && rang <= 60, `rang ${rang} times`);
    close(a, c);
});
