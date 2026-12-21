// End-to-end tests for walkie-talkie signalling: real Socket.IO server +
// clients, database stubbed. Run: node --test sockets/walkieSocket.test.js
process.env.WALKIE_FLOOR_MAX_MS = '300';
process.env.WALKIE_INVITE_REPEAT_MS = '0';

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
stub('../utils/pushNotifications', { sendPushToProfile: async (id, n) => { pushes.push({ id, n }); } });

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
    assert.equal(pushes[0].n.data.type, 'walkie_invite');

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
