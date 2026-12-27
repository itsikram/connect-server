// Web pushes while the person has Connect open somewhere: calls and missed
// calls still go out (a missed call stops the ringing on their other devices),
// anything else stays quiet. Run: node --test utils/webPushFocus.test.js
process.env.VAPID_PUBLIC_KEY = 'public';
process.env.VAPID_PRIVATE_KEY = 'private';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const stub = (request, exports) => {
    const resolved = require.resolve(request.startsWith('.') ? path.join(__dirname, request) : request);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

let focused = false;
const sent = [];
stub('web-push', {
    setVapidDetails: () => {},
    sendNotification: async (_subscription, payload) => { sent.push(JSON.parse(payload)); return { statusCode: 201 }; },
});
stub('./db', {
    prisma: { profile: { findUnique: async () => ({ webPushSubscriptions: [{ endpoint: 'https://push.test/1', keys: { p256dh: 'k', auth: 'a' } }] }) } },
    jsonArray: (value) => (Array.isArray(value) ? value : []),
    editProfileJsonArray: async () => [],
    toId: String,
});
stub('./pushImage', { resolvePushImageUrl: () => null, lookupSenderImage: async () => null });
stub('../sockets/presence', { isProfileFocused: () => focused });

const { sendWebPushToProfile } = require('./webPush');
const push = (type) => sendWebPushToProfile('p1', { title: 't', body: 'b', type, data: { type } });

test.beforeEach(() => { sent.length = 0; focused = false; });

test('Connect open on one device: a missed call still reaches the others', async () => {
    focused = true;
    await push('incoming_call');
    await push('missed_call');
    const like = await push('like');
    assert.deepEqual(sent.map((p) => p.data.type), ['incoming_call', 'missed_call']);
    assert.equal(like.skipped, 'focused');
});

test('Connect not open: everything goes out', async () => {
    await push('missed_call');
    await push('like');
    assert.equal(sent.length, 2);
});
