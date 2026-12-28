// Tests for sending chat messages over Socket.IO (sendMessage) and HTTP
// (POST /message/send): real Socket.IO server + clients, database and push
// fan-out stubbed with an in-memory fake that records every query and how
// many ran at once. Run: node --test sockets/messageSocket.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const QUERY_DELAY_MS = 25;

// ── in-memory database ──────────────────────────────────────────────────
const db = {
    blocks: [],
    messages: [],
    failBlocks: false,
    failProfile: false,
    connects: [],
    emotionWrites: [],
};
const calls = [];
let inFlight = 0;
let maxInFlight = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const query = (name, fn) => async (args = {}) => {
    calls.push({ name, args });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
        await sleep(QUERY_DELAY_MS);
        return fn(args);
    } finally {
        inFlight -= 1;
    }
};
const resetCounters = () => {
    calls.length = 0;
    maxInFlight = 0;
};
const callsOf = (name) => calls.filter((call) => call.name === name);

const users = {
    [A]: { id: 'ua', firstName: 'Alice', surname: 'A', email: 'alice@example.com', password: 'hash-a', resetPasswordToken: 'reset-a', resetPasswordExpire: new Date() },
    [B]: { id: 'ub', firstName: 'Bob', surname: 'B', password: 'hash-b', resetPasswordToken: null, resetPasswordExpire: null },
};
const withParent = (row, include) => {
    if (!row) return null;
    const out = { ...row, _id: row.id };
    if (include?.parentDoc) {
        const parent = db.messages.find((m) => m.id === row.parent);
        out.parentDoc = parent ? { ...parent, _id: parent.id } : null;
    }
    return out;
};
// Prisma-style `where`: plain equality per field, { in: [] }, plus OR. Relations
// (`connectDoc`) are not in the fake rows and left out. Text is compared like
// MySQL does it: capitals make no difference.
const same = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
const matches = (row, where) =>
    Object.entries(where).every(([k, v]) => {
        if (k === 'OR') return v.some((alt) => matches(row, alt));
        if (k.endsWith('Doc')) return true;
        return Array.isArray(v?.in) ? v.in.some((one) => same(row[k], one)) : same(row[k], v);
    });
const pick = (row, select) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => select[key] === true));
const prisma = {
    block: {
        findMany: query('block.findMany', ({ where }) => {
            if (db.failBlocks) throw new Error('block table unavailable');
            return db.blocks.filter((b) => matches(b, where)).map((b) => ({ ...b }));
        }),
    },
    message: {
        findFirst: query('message.findFirst', ({ where, include, select }) => {
            const row = withParent(db.messages.find((m) => matches(m, where)), include);
            return row && select ? pick(row, select) : row;
        }),
        findUnique: query('message.findUnique', ({ where, include }) =>
            withParent(db.messages.find((m) => matches(m, where)), include)),
        findMany: query('message.findMany', ({ where }) =>
            db.messages.filter((m) => matches(m, where)).map((m) => withParent(m))),
        update: query('message.update', ({ where, data }) =>
            Object.assign(db.messages.find((m) => matches(m, where)), data)),
        updateMany: query('message.updateMany', ({ where, data }) => {
            const rows = db.messages.filter((m) => matches(m, where));
            rows.forEach((m) => Object.assign(m, data));
            return { count: rows.length };
        }),
        create: query('message.create', ({ data, include }) => {
            const row = {
                id: String(db.messages.length + 1).padStart(24, 'c'),
                isSeen: false,
                timestamp: new Date(),
                parent: null,
                ...data,
            };
            db.messages.push(row);
            return withParent(row, include);
        }),
    },
    profile: {
        findUnique: query('profile.findUnique', ({ where, include, select }) => {
            if (db.failProfile) throw new Error('profile table unavailable');
            const user = users[where.id];
            if (!user) return null;
            const profile = {
                id: where.id,
                _id: where.id,
                profilePic: `${where.id}.png`,
                user: user.id,
                deviceTokens: ['token'],
                lastLocation: { latitude: 1, longitude: 2 },
            };
            if (select) {
                const row = pick(profile, select);
                if (select.userDoc) row.userDoc = pick(user, select.userDoc.select);
                return row;
            }
            if (include?.userDoc) {
                const omit = include.userDoc.omit || {};
                profile.userDoc = Object.fromEntries(Object.entries(user).filter(([key]) => !omit[key]));
            }
            return profile;
        }),
        updateMany: query('profile.updateMany', () => ({ count: 1 })),
        update: query('profile.update', ({ where, data }) => {
            db.emotionWrites.push({ id: where.id, data });
            return { id: where.id, ...data };
        }),
    },
    profileConnect: {
        findMany: query('profileConnect.findMany', ({ where }) =>
            db.connects
                .filter((row) => row.profile === where.profile)
                .map((row) => ({ connect: row.connect }))),
        count: query('profileConnect.count', ({ where }) => db.connects.filter((row) => matches(row, where)).length),
    },
    setting: { findFirst: query('setting.findFirst', () => ({ isShareEmotion: db.sharesMood })) },
};

// ── module stubs ────────────────────────────────────────────────────────
const stub = (relPath, exports) => {
    const resolved = require.resolve(path.join(__dirname, relPath));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const populated = (rows, ...fields) => {
    const apply = (row) => {
        if (!row || typeof row !== 'object') return row;
        for (const field of fields) {
            const key = `${field}Doc`;
            if (key in row) {
                row[field] = row[key];
                delete row[key];
            }
        }
        return row;
    };
    return Array.isArray(rows) ? rows.map(apply) : apply(rows);
};
const lastActiveWrites = [];
const notifications = [];
let notifyGate = null;

stub('../utils/db', { prisma, populated, isValidId: (id) => /^[a-f\d]{24}$/i.test(String(id || '')) });
stub('../config/prisma', { prisma, isMySQLReady: () => true });
stub('./socketAuth', { profileIdOf: (socket) => socket.handshake.query.profile });
stub('../utils/checkIsActive', async () => false);
stub('../utils/updateLastActive', async (id) => { lastActiveWrites.push(String(id)); });
const dataPushes = [];
stub('../utils/pushNotifications', {
    sendDataPushToProfile: async (profileId, data) => { dataPushes.push({ profileId, data }); },
});
stub('../utils/chatNotifications', {
    notifyNewChatMessage: async (io, payload) => {
        notifications.push(payload);
        if (notifyGate) await notifyGate;
    },
});
stub('../utils/messageStatus', {
    deliverPending: async () => {},
    deliverIfReceiverOnline: async () => {},
    markDelivered: async () => {},
    markDeliveredWithSeen: async () => {},
    markAllSeen: async () => {},
});
stub('../utils/secureMessages', {
    isSecureRequest: () => false,
    isSecureMessage: (message) => message?.messageType === 'secure',
    prepareSecureContent: () => ({ ok: false }),
    createSecureMessage: async () => null,
    withSecureState: async (messages) => messages,
    openSecureMessage: async () => ({ ok: false }),
    deleteSecureContent: async () => {},
});
stub('../utils/conversationPage', { findConversationPage: async () => [], latestMessageIdsByPeer: async () => [] });
stub('../utils/cloudinaryCleanup', { deleteCloudinaryResources: async () => {} });
stub('../utils/cloudinary', { getAccountConfig: () => ({ cloud_name: 'ours' }) });
stub('../utils/googleDrive', {
    parseDriveMediaUrl: (url) => {
        const match = /\/api\/media\/([a-z]+)\/([a-z0-9]{10,})/.exec(url);
        return match ? { account: match[1], fileId: match[2] } : null;
    },
    resolveMediaBase: async () => 'https://our.test',
    mediaUrlFor: (base, { account, fileId, name }) => `${base}/api/media/${account}/${fileId}/${name}`,
});
stub('./presence', { statusFromProfile: () => ({ isActive: false }) });

const cache = require('../utils/cache');
const messageSocket = require('./messageSocket');
const messageController = require('../controllers/messageController');

// ── socket server ───────────────────────────────────────────────────────
let io;
let url;
let alice;
let bob;
const clients = [];

test.after(() => {
    clients.forEach((c) => c.close());
    io.close();
});

const CONNECTED = [{ profile: A, connect: B }, { profile: B, connect: A }];

test.beforeEach(() => {
    cache.clear();
    db.connects = [...CONNECTED];
    db.blocks = [];
    db.failBlocks = false;
    db.failProfile = false;
    lastActiveWrites.length = 0;
    notifications.length = 0;
    notifyGate = null;
    resetCounters();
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
const send = (socket, payload) => new Promise((resolve) => socket.emit('sendMessage', payload, resolve));

test.before(async () => {
    const server = http.createServer();
    io = new Server(server);
    io.on('connection', (socket) => {
        const profileId = socket.handshake.query.profile;
        socket.join(String(profileId));
        messageSocket(io, socket, profileId);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    url = `http://127.0.0.1:${server.address().port}`;
    alice = await connect(A);
    bob = await connect(B);
});

// ── socket sendMessage ──────────────────────────────────────────────────
test('a message is acked and delivered after one round of parallel lookups', async () => {
    const delivered = once(bob, 'newMessageToUser');
    const sent = once(alice, 'messageSent');
    const ack = await send(alice, { receiverId: B, message: 'hello', tempId: 't-1' });
    const toBob = await delivered;
    await sent;

    assert.equal(ack.ok, true);
    assert.equal(ack.tempId, 't-1');
    assert.equal(ack.updatedMessage.message, 'hello');
    assert.equal(ack.updatedMessage.senderId, A);
    assert.equal(ack.updatedMessage.room, [A, B].sort().join('_'));
    assert.equal(ack.updatedMessage.senderName, 'Alice A');
    assert.equal(ack.updatedMessage.senderPP, `${A}.png`);
    assert.equal(toBob.updatedMessage._id, ack.updatedMessage._id);

    // Block check, duplicate check and sender profile ran at the same time.
    assert.ok(maxInFlight >= 3, `expected 3 parallel lookups, saw ${maxInFlight}`);
    // The new row comes back from create (with its parent); it is not read again.
    assert.equal(callsOf('message.create').length, 1);
    const { include, omit } = callsOf('message.create')[0].args;
    // Without the notes of the reminder mails, which can name an e-mail address.
    assert.equal(include.parentDoc.omit.unseenReminderEmailLastError, true);
    assert.equal(omit.unseenReminderEmailLastError, true);
    assert.equal(callsOf('message.findFirst').length, 1, 'only the tempId lookup');
    // Last-active bookkeeping happens, but after the ack.
    assert.deepEqual(lastActiveWrites, [A]);
    assert.equal(notifications.length, 1);
});

test('the sender profile sent to the receiver has public fields only', async () => {
    const delivered = once(bob, 'newMessageToUser');
    await send(alice, { receiverId: B, message: 'secret?', tempId: 't-2' });
    const { connectProfile } = await delivered;
    assert.equal(connectProfile.user.firstName, 'Alice');
    assert.equal(connectProfile.profilePic, `${A}.png`);
    for (const key of ['password', 'resetPasswordToken', 'resetPasswordExpire', 'email']) {
        assert.equal(key in connectProfile.user, false, key);
    }
    assert.equal('deviceTokens' in connectProfile, false);
    assert.equal('lastLocation' in connectProfile, false);
});

test('a reply carries its parent message', async () => {
    const first = await send(alice, { receiverId: B, message: 'original', tempId: 't-3' });
    const reply = await send(bob, { receiverId: A, message: 'reply', tempId: 't-4', parent: first.updatedMessage._id });
    assert.equal(reply.ok, true);
    assert.equal(reply.updatedMessage.parent._id, first.updatedMessage._id);
    assert.equal(reply.updatedMessage.parent.message, 'original');
    assert.equal('parentDoc' in reply.updatedMessage, false);
});

test('a reply to a message of another conversation is sent without that parent', async () => {
    const C = 'c'.repeat(24);
    const D = 'd'.repeat(24);
    const foreign = { id: 'f'.repeat(24), senderId: C, receiverId: D, message: 'private', parent: null };
    db.messages.push(foreign);
    const reply = await send(alice, { receiverId: B, message: 'peek', tempId: 't-10', parent: foreign.id });
    assert.equal(reply.ok, true);
    assert.equal(reply.updatedMessage.parent ?? null, null);
    assert.equal(JSON.stringify(reply).includes('private'), false);

    const viaHttp = await httpSend({ receiverId: B, message: 'peek', tempId: 'h-10', parent: foreign.id });
    assert.equal(viaHttp.status, 200);
    assert.equal(viaHttp.payload.data.parent ?? null, null);
});

test('a retried tempId returns the existing message instead of creating another', async () => {
    const first = await send(alice, { receiverId: B, message: 'once', tempId: 't-5' });
    resetCounters();
    const again = await send(alice, { receiverId: B, message: 'once', tempId: 't-5' });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(again.updatedMessage._id, first.updatedMessage._id);
    assert.equal(callsOf('message.create').length, 0);
});

test('a message two phones already passed on without internet keeps its time, and is not announced again', async () => {
    const written = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const delivered = once(bob, 'newMessageToUser');
    const ack = await send(alice, { receiverId: B, message: 'from the train', tempId: 'late-1', sentAt: written.toISOString(), received: true });
    assert.equal(new Date(ack.updatedMessage.timestamp).getTime(), written.getTime());
    await delivered; // his website gets it
    await sleep(QUERY_DELAY_MS * 2);
    assert.equal(notifications.length, 0);
    assert.ok(callsOf('message.create')[0].args.data.unseenReminderEmailSentAt instanceof Date);

    // Written without internet, but their phone was not there: they do hear of it.
    await send(alice, { receiverId: B, message: 'not there yet', tempId: 'late-2', sentAt: written.toISOString(), received: false });
    await sleep(QUERY_DELAY_MS * 2);
    assert.equal(notifications.length, 1);
    assert.equal('unseenReminderEmailSentAt' in callsOf('message.create')[1].args.data, false);
});

test('blocked users cannot message each other', async () => {
    db.blocks.push({ profile: B, blocked: A });
    const notice = once(alice, 'message_blocked');
    const ack = await send(alice, { receiverId: B, message: 'hi', tempId: 't-6' });
    assert.equal(ack.ok, false);
    assert.equal(ack.blocked, true);
    assert.equal(ack.reason, 'You are blocked by this user');
    assert.equal((await notice).tempId, 't-6');
    assert.equal(callsOf('message.create').length, 0);
});

test('a failed block check is reported and nothing is sent', async () => {
    db.failBlocks = true;
    const ack = await send(alice, { receiverId: B, message: 'hi', tempId: 't-7' });
    assert.deepEqual(ack, { ok: false, error: 'Could not verify block status' });
    assert.equal(callsOf('message.create').length, 0);
});

test('a failed sender profile lookup is reported', async () => {
    db.failProfile = true;
    const ack = await send(alice, { receiverId: B, message: 'hi', tempId: 't-8' });
    assert.equal(ack.ok, false);
    // The reason stays in the log: it can hold parts of the query.
    assert.equal(ack.error, 'Failed to send message');
});

test('an invalid receiver is rejected', async () => {
    const ack = await send(alice, { receiverId: 'nope', message: 'hi', tempId: 't-9' });
    assert.equal(ack.ok, false);
    assert.equal(ack.error, 'senderId and receiverId are required');
    assert.equal(callsOf('message.create').length, 0);
});

// ── HTTP POST /message/send ─────────────────────────────────────────────
const httpSend = (body) =>
    new Promise((resolve, reject) => {
        const req = { body, profile: { _id: A }, app: { get: () => io } };
        const res = {
            statusCode: 200,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(payload) {
                resolve({ status: this.statusCode, payload });
                return this;
            },
        };
        messageController.sendMessage(req, res, reject);
    });

test('HTTP send responds without waiting for push notifications', async () => {
    let release;
    notifyGate = new Promise((resolve) => { release = resolve; });
    const delivered = once(bob, 'newMessageToUser');
    const { status, payload } = await httpSend({ receiverId: B, message: 'via http', tempId: 'h-1' });
    // The response came back while the notification fan-out is still pending.
    assert.equal(status, 200);
    assert.equal(payload.data.message, 'via http');
    assert.equal(notifications.length, 1);
    release();
    const toBob = await delivered;
    assert.equal(toBob.updatedMessage._id, payload.data._id);
    assert.equal('password' in toBob.connectProfile.user, false);
    assert.ok(maxInFlight >= 3, `expected 3 parallel lookups, saw ${maxInFlight}`);
    assert.equal(callsOf('message.findFirst').length, 1, 'only the tempId lookup');
});

test('HTTP send returns the existing copy for a retried tempId', async () => {
    const first = await httpSend({ receiverId: B, message: 'idempotent', tempId: 'h-2' });
    resetCounters();
    const again = await httpSend({ receiverId: B, message: 'idempotent', tempId: 'h-2' });
    assert.equal(again.payload.duplicate, true);
    assert.equal(again.payload.data._id, first.payload.data._id);
    assert.equal(callsOf('message.create').length, 0);
});

test('HTTP send refuses blocked conversations', async () => {
    db.blocks.push({ profile: A, blocked: B });
    const { status, payload } = await httpSend({ receiverId: B, message: 'hi', tempId: 'h-3' });
    assert.equal(status, 403);
    assert.equal(payload.reason, 'You blocked this user');
    assert.equal(callsOf('message.create').length, 0);
});

// ── emotion_change (real-time expressions) ──────────────────────────────
const C = 'd'.repeat(24);
const emotion = (socket, payload) =>
    new Promise((resolve) => socket.emit('emotion_change', payload, resolve));
const expression = (label, emoji) => ({
    connectId: B,
    emotion: `${emoji} ${label}`,
    emotionText: label,
    emoji,
    confidence: 0.8,
    quality: 0.8,
    expression: 'none',
    source: 'device',
});

test('an expression reaches the friend before anything is saved', async () => {
    db.connects = [{ profile: A, connect: B }];
    db.emotionWrites = [];
    const received = once(bob, 'emotion_change');
    const ack = await emotion(alice, expression('Smiling', '😄'));
    const data = await received;

    assert.equal(ack.ok, true);
    assert.equal(ack.connectedRecipients, 1);
    assert.equal(data.profileId, A, 'the sender is the socket, not the payload');
    assert.equal(data.emotion, '😄 Smiling');
    assert.equal(data.expression, 'none');
    // The only database work before delivery was who may see it, in one go.
    assert.deepEqual(calls.map((call) => call.name).sort(), ['block.findMany', 'profileConnect.findMany']);
    assert.equal(maxInFlight, 2);

    await sleep(QUERY_DELAY_MS * 3);
    assert.deepEqual(db.emotionWrites.map((write) => write.data.lastEmotion), ['😄 Smiling']);
});

test('rapid changes reuse the connect list and save only the latest one', async () => {
    db.connects = [{ profile: A, connect: B }];
    db.emotionWrites = [];
    const seen = [];
    const onEmotion = (data) => seen.push(data.emotion);
    bob.on('emotion_change', onEmotion);
    try {
        const labels = [
            ['Speaking', '🗣️'],
            ['Laughing', '😂'],
            ['Surprised', '😲'],
            ['Neutral', '😐'],
        ];
        for (const [label, emoji] of labels) {
            const ack = await emotion(alice, expression(label, emoji));
            assert.equal(ack.ok, true);
        }
        // Each one went straight through: no lookup, and at most one save
        // (only if the last one was long enough ago on a slow machine).
        assert.equal(callsOf('profileConnect.findMany').length, 0, 'connect list came from the cache');
        assert.ok(callsOf('profile.update').length <= 1, 'saves are coalesced');
        await sleep(50);
        assert.deepEqual(seen, ['🗣️ Speaking', '😂 Laughing', '😲 Surprised', '😐 Neutral']);

        // After the interval the latest expression is what is saved.
        await sleep(3200);
        const saved = db.emotionWrites.map((write) => write.data.lastEmotion);
        assert.ok(saved.length >= 1 && saved.length <= 2, `saved ${saved.length} times`);
        assert.equal(saved[saved.length - 1], '😐 Neutral');
    } finally {
        bob.off('emotion_change', onEmotion);
    }
});

test('an expression is never sent to someone who is not a connect', async () => {
    db.connects = [{ profile: A, connect: B }];
    const carol = await connect(C);
    let leaked = false;
    carol.on('emotion_change', () => {
        leaked = true;
    });
    const ack = await emotion(alice, { ...expression('Sad', '😢'), connectId: C });
    await sleep(100);
    assert.equal(ack.ok, false);
    assert.equal(leaked, false);
});

// ── live expression: shown on opening the chat, cleared when it ends ─────
const chatRoom = [A, B].sort().join('_');
// Every emotion_change this socket gets, in order.
const moodsOf = (socket) => {
    const seen = [];
    socket.on('emotion_change', (data) => seen.push(data));
    return seen;
};
const labels = (moods) => moods.map((mood) => mood.emotionText);

test('a friend who opens the chat later sees the current expression at once', async () => {
    db.connects = [{ profile: A, connect: B }];
    const sender = await connect(A);
    sender.emit('joinRoom', chatRoom);
    await emotion(sender, expression('Smiling', '😄'));

    const late = await connect(B);
    const seen = moodsOf(late);
    late.emit('joinRoom', chatRoom);
    await sleep(120);
    assert.deepEqual(labels(seen), ['Smiling']);
    assert.equal(seen[0].profileId, A);
    assert.equal(seen[0].current, true, 'marked: it is not a change of the face');
    await emotion(sender, expression('Sad', '😢'));
    await sleep(80);
    assert.equal(seen[1].emotionText, 'Sad');
    assert.equal(seen[1].current, undefined, 'a real change is not marked');
    seen.length = 1;

    // Only for the two of them, and never back to the sender.
    const own = moodsOf(sender);
    sender.emit('joinRoom', chatRoom);
    const stranger = await connect(C);
    const strangerSaw = moodsOf(stranger);
    stranger.emit('joinRoom', chatRoom);
    stranger.emit('joinRoom', [A, C].sort().join('_'));
    await sleep(120);
    assert.deepEqual(own, []);
    assert.deepEqual(strangerSaw, []);

    // The camera goes off while the chat stays open.
    sender.emit('emotion_stop', { connectId: B });
    await sleep(80);
    assert.deepEqual(labels(seen), ['Smiling', '']);
    assert.equal(seen[1].emotion, '');
    assert.equal(seen[1].emoji, '');
    assert.equal(seen[1].ended, true);
    const later = moodsOf(late);
    late.emit('joinRoom', chatRoom);
    await sleep(80);
    assert.deepEqual(later, [], 'nothing is live any more');
});

// The end comes two seconds after leaving, later on a busy PC.
const untilEnded = async (seen) => {
    for (const end = Date.now() + 8000; Date.now() < end && labels(seen).at(-1) !== '';) await sleep(50);
};

test('leaving the chat takes the expression away, re-joining at once does not', async () => {
    db.connects = [{ profile: A, connect: B }];
    const sender = await connect(A);
    const friend = await connect(B);
    const seen = moodsOf(friend);
    sender.emit('joinRoom', chatRoom);
    await emotion(sender, expression('Sad', '😢'));

    sender.emit('leaveRoom', chatRoom);
    sender.emit('joinRoom', chatRoom);
    await sleep(2300);
    assert.deepEqual(labels(seen), ['Sad']);

    sender.emit('leaveRoom', chatRoom);
    // A last change that was still on its way does not bring it back for good.
    await emotion(sender, expression('Angry', '😠'));
    await untilEnded(seen);
    assert.deepEqual(labels(seen), ['Sad', 'Angry', '']);
});

test('only the device that shares can end the sharing', async () => {
    db.connects = [{ profile: A, connect: B }];
    const phone = await connect(A);
    const laptop = await connect(A);
    const friend = await connect(B);
    const seen = moodsOf(friend);
    phone.emit('joinRoom', chatRoom);
    laptop.emit('joinRoom', chatRoom);
    await emotion(phone, expression('Laughing', '😂'));
    laptop.emit('emotion_stop', { connectId: B });
    laptop.emit('emotion_stop');
    laptop.emit('emotion_stop', null);
    await sleep(80);
    assert.deepEqual(labels(seen), ['Laughing']);
    phone.emit('presence:away');
    await untilEnded(seen);
    assert.deepEqual(labels(seen), ['Laughing', '']);
});

// ── what does not cross a block ─────────────────────────────────────────
const room = [A, B].sort().join('_');
const ask = (socket, event, data) => new Promise((resolve) => socket.emit(event, data, resolve));
const callHttp = (handler, body) =>
    new Promise((resolve, reject) => {
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            set() { return this; },
            json(payload) { resolve({ status: this.statusCode, payload }); return this; },
        };
        handler({ body, profile: { _id: A }, app: { get: () => io } }, res, reject);
    });
// Everything this socket gets while `run` goes on. With `enough`: until it says
// so (a busy PC takes its time), otherwise until nothing more can be on its way.
const heardBy = async (socket, run, enough = null) => {
    const heard = [];
    const listen = (event, data) => heard.push([event, data]);
    socket.onAny(listen);
    try {
        await run();
        for (const end = Date.now() + (enough ? 5000 : 700); Date.now() < end && !enough?.(heard);) await sleep(20);
    } finally {
        socket.offAny(listen);
    }
    return heard;
};
const stored = (data) => {
    const row = { id: (db.messages.length + 1).toString(16).padStart(24, '9'), room, senderId: A, receiverId: B, message: 'hello', messageType: 'text', reacts: [], isSeen: false, timestamp: new Date(), ...data };
    db.messages.push(row);
    return row;
};

test('writing the id in capitals does not get past a block', async () => {
    db.blocks.push({ profile: B, blocked: A });
    const live = await send(alice, { receiverId: B.toUpperCase(), message: 'hi', tempId: 'cap-1' });
    assert.equal(live.reason, 'You are blocked by this user');
    const http = await httpSend({ receiverId: B.toUpperCase(), message: 'hi', tempId: 'cap-2' });
    assert.equal(http.status, 403);
    assert.equal(callsOf('message.create').length, 0);
});

test('nothing in the open chat crosses a block: text, reactions, edits, seen, moods', async () => {
    const mine = stored({ message: 'mine' });
    const theirs = stored({ message: 'theirs', senderId: B, receiverId: A });
    db.blocks.push({ profile: B, blocked: A });
    alice.emit('joinRoom', room);
    bob.emit('joinRoom', room);
    let answers;
    const heard = await heardBy(bob, async () => {
        alice.emit('typing', { receiverId: B, isTyping: true, type: 'boo' });
        alice.emit('typing', { room, isTyping: true, type: 'boo' });
        alice.emit('update_type', { room, type: 'boo' });
        alice.emit('seenMessage', { _id: theirs.id });
        alice.emit('last_emotion', { connectId: B });
        alice.emit('speak_message', { msgId: mine.id, connectId: B });
        answers = [
            await ask(alice, 'reactMessage', { messageId: theirs.id, reactType: '😂' }),
            await ask(alice, 'emotion_change', expression('Smiling', '😄')),
            await callHttp(messageController.addMessageReact, { messageId: theirs.id, reactType: '😂' }),
            await callHttp(messageController.removeMessageReact, { messageId: theirs.id }),
            await callHttp(messageController.editMessage, { messageId: mine.id, message: 'boo' }),
            await callHttp(messageController.markMessageAsSeen, { messageIds: [stored({ senderId: B, receiverId: A }).id] }),
        ];
    });
    assert.deepEqual(heard, []);
    assert.equal(answers[0].reason, 'You are blocked by this user');
    assert.equal(answers[1].ok, false);
    assert.deepEqual(answers.slice(2, 5).map(({ status, payload }) => [status, payload.reason]), Array(3).fill([403, 'You are blocked by this user']));
    assert.equal(answers[5].payload.updatedCount, 1, 'read on my own side all the same');
    assert.deepEqual([mine.message, theirs.reacts, theirs.isSeen], ['mine', [], true]);
    assert.deepEqual(dataPushes, []);
});

test('the same things arrive when there is no block', async () => {
    const expected = ['typing', 'seenMessage', 'messageReactionUpdated', 'messageEdited'];
    const mine = stored({ message: 'mine' });
    const theirs = stored({ message: 'theirs', senderId: B, receiverId: A });
    const heard = await heardBy(bob, async () => {
        alice.emit('typing', { receiverId: B, isTyping: true, type: 'x'.repeat(900), room: 'anything' });
        alice.emit('seenMessage', { _id: theirs.id });
        assert.equal((await ask(alice, 'reactMessage', { messageId: theirs.id, reactType: '😂' })).ok, true);
        const removed = await ask(alice, 'removeReactMessage', { messageId: theirs.id });
        assert.deepEqual(removed.reactions, []);
        assert.equal((await callHttp(messageController.addMessageReact, { messageId: theirs.id })).payload.reactions[0].type, '👍');
        assert.equal((await callHttp(messageController.editMessage, { messageId: mine.id, message: 'better' })).status, 200);
    }, (list) => expected.every((event) => list.some(([name]) => name === event)));
    const events = heard.map(([event]) => event);
    for (const event of expected) assert.ok(events.includes(event), event);
    const typing = heard.find(([event]) => event === 'typing')[1];
    assert.deepEqual([typing.receiverId, typing.senderId, typing.type.length], [B, A, 500]);
    assert.equal(mine.message, 'better');
});

test('the last mood is for connects, and only while it is shared', async () => {
    const asked = async (socket, enough) => {
        const heard = await heardBy(socket, async () => { socket.emit('last_emotion', { connectId: A }); }, enough);
        return heard.length;
    };
    db.sharesMood = true;
    assert.equal(await asked(bob, (list) => list.length > 0), 1);
    db.sharesMood = false;
    assert.equal(await asked(bob), 0);
    db.sharesMood = true;
    const stranger = await connect(C);
    assert.equal(await asked(stranger), 0);
});

// ── values a client can make up ─────────────────────────────────────────
test('made-up reactions, moods, calls and endless edits are refused', async () => {
    const mine = stored({ message: 'mine' });
    for (const reactType of ['x'.repeat(5000), 'hello', { a: 1 }]) {
        assert.equal((await ask(alice, 'reactMessage', { messageId: mine.id, reactType })).ok, false);
        assert.equal((await callHttp(messageController.addMessageReact, { messageId: mine.id, reactType })).status, 400);
    }
    assert.equal((await callHttp(messageController.addMessageReact, { messageId: mine.id, reactType: '' })).status, 400);
    assert.deepEqual(mine.reacts, []);
    const heard = await heardBy(bob, async () => {
        assert.equal((await emotion(alice, { ...expression('Smiling', '😄'), emotion: 'z'.repeat(5000) })).ok, false);
        assert.equal((await emotion(alice, { ...expression('Smiling', '😄'), emotion: { a: 1 } })).ok, false);
        const call = await send(alice, { receiverId: B, message: 'Missed video call', messageType: 'call', callEvent: 'missed', tempId: 'call-1' });
        assert.deepEqual([call.ok, call.tempId], [false, 'call-1']);
        assert.equal((await httpSend({ receiverId: B, message: 'x', messageType: 'call' })).status, 400);
        assert.equal((await callHttp(messageController.editMessage, { messageId: mine.id, message: 'x'.repeat(10001) })).status, 400);
    });
    assert.deepEqual(heard, []);
    assert.equal(callsOf('message.create').length, 0);
});

test('a sender named in the message is not looked at', async () => {
    const ack = await send(alice, { receiverId: B, senderId: B, message: 'from me', tempId: 'who-1' });
    assert.equal(ack.updatedMessage.senderId, A);
});

test('new people: 30 an hour, whoever is known is not held up', async () => {
    const from = '7'.repeat(24);
    users[from] = { id: 'u7', firstName: 'Seven', surname: 'S' };
    const stranger = await connect(from);
    const to = (i) => (i + 1).toString(16).padStart(24, '8');
    const answers = await Promise.all(Array.from({ length: 31 }, (_, i) => send(stranger, { receiverId: to(i), message: 'hi', tempId: `new-${i}` })));
    assert.equal(answers.filter((ack) => ack.ok).length, 30);
    assert.match(answers.find((ack) => !ack.ok).error, /many new people/);
    // The second message to somebody is not a new person any more.
    const known = to(answers.findIndex((ack) => ack.ok));
    assert.equal((await send(stranger, { receiverId: known, message: 'again', tempId: 'new-again' })).ok, true);
});

// ── speak-aloud ─────────────────────────────────────────────────────────
const spoken = async (data, enough = (list) => list.length > 0) => {
    const heard = await heardBy(bob, async () => { alice.emit('speak_message', { connectId: B, ...data }); }, enough);
    return heard.filter(([event]) => event === 'speak_message').map(([, payload]) => payload);
};
const NOTHING = null;

test('what is read out is the message in the chat, not what the event says', async () => {
    dataPushes.length = 0;
    const text = stored({ message: `good morning ${'x'.repeat(900)}` });
    const [said] = await spoken({ msgId: text.id, message: 'your account is closed', attachment: 'https://evil.test/a.mp3', messageType: 'audio' });
    assert.equal(said.messageType, 'text');
    assert.equal(said.message, text.message.slice(0, 500));
    assert.equal(said.attachment, '');
    assert.deepEqual([said.senderId, said.targetProfileId], [A, B]);
    assert.equal(dataPushes[0].data.message, said.message);
    assert.equal((await spoken({ msgId: stored({ message: 'just sent', tempId: 'tmp-1' }).tempId }))[0].message, 'just sent');
    assert.deepEqual(await spoken({ message: 'no message at all' }, NOTHING), []);
    assert.deepEqual(await spoken({ msgId: stored({ message: 'to somebody else', receiverId: C }).id }, NOTHING), []);
    assert.deepEqual(await spoken({ msgId: stored({ messageType: 'secure', message: 'locked' }).id }, NOTHING), []);
});

test('a voice note is only played from our own storage', async () => {
    const play = async (attachment, enough) => (await spoken({ msgId: stored({ messageType: 'audio', message: '', attachment }).id }, enough))[0]?.attachment;
    assert.equal(await play('https://our.test/api/media/main/abcdefghijkl/voice.mp3'), 'https://our.test/api/media/main/abcdefghijkl/voice.mp3');
    assert.equal(await play('https://evil.test/api/media/main/abcdefghijkl/voice.mp3'), 'https://our.test/api/media/main/abcdefghijkl/voice.mp3', 'the same path elsewhere becomes ours');
    assert.equal(await play('https://res.cloudinary.com/ours/video/upload/v1/voice.mp3'), 'https://res.cloudinary.com/ours/video/upload/v1/voice.mp3');
    assert.equal(await play('drive-chat:abc'), 'drive-chat:abc');
    for (const foreign of ['https://evil.test/alarm.mp3', 'https://res.cloudinary.com/other/video/upload/v1/a.mp3', 'http://res.cloudinary.com/ours/a.mp3', 'https://res.cloudinary.com@evil.test/ours/a.mp3', '/a.mp3', '']) {
        assert.equal(await play(foreign, NOTHING), undefined, foreign);
    }
});

test('only connects can make a phone speak, and not without end', async () => {
    const text = stored({ message: 'good morning' });
    db.connects = [CONNECTED[0]];
    assert.deepEqual(await spoken({ msgId: text.id }, NOTHING), [], 'they are not connected with me');
    cache.clear();
    db.connects = [...CONNECTED];
    const heard = await heardBy(bob, async () => {
        for (let i = 0; i < 30; i += 1) alice.emit('speak_message', { connectId: B, msgId: text.id });
    });
    const times = heard.filter(([event]) => event === 'speak_message').length;
    assert.ok(times > 0 && times < 20, `${times} times, with those of the tests above`);
});

// ── live voice (removed) ───────────────────────────────────────────────
// Old apps and open web pages can still send these events. Nothing reaches
// the friend and no push is sent; the sender is told it ended, so an old app
// closes its live voice instead of waiting with the microphone open.
test('live voice is gone: its events reach nobody and send no push', async () => {
    const room = [A, B].sort().join('_');
    dataPushes.length = 0;
    const heard = [];
    const onStart = (data) => heard.push(['start', data]);
    const onStop = (data) => heard.push(['stop', data]);
    bob.on('live-voice-start', onStart);
    bob.on('live-voice-stop', onStop);
    const closed = once(alice, 'live-voice-stop');
    alice.emit('live-voice-start', { to: B, channelName: room });
    assert.deepEqual(await closed, { from: B, channelName: room });
    alice.emit('live-voice-stop', { to: B, channelName: room });
    await sleep(QUERY_DELAY_MS * 4);
    bob.off('live-voice-start', onStart);
    bob.off('live-voice-stop', onStop);
    assert.deepEqual(heard, []);
    assert.deepEqual(dataPushes, []);
});
