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

const keys = { p256dh: 'k', auth: 'a' };
let focused = false;
let stored = [];
const sent = [];
const asked = [];
stub('web-push', {
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload, options) => {
        asked.push([subscription.endpoint, options.timeout > 0]);
        sent.push(JSON.parse(payload));
        return { statusCode: 201 };
    },
});
stub('./db', {
    prisma: { profile: { findUnique: async () => ({ webPushSubscriptions: stored }) } },
    jsonArray: (value) => (Array.isArray(value) ? value : []),
    editProfileJsonArray: async () => [],
    toId: String,
});
stub('./pushImage', { resolvePushImageUrl: () => null, lookupSenderImage: async () => null });
stub('../sockets/presence', { isProfileFocused: () => focused });

const { sendWebPushToProfile, isPushAddress } = require('./webPush');
const push = (type) => sendWebPushToProfile('p1', { title: 't', body: 'b', type, data: { type } });

test.beforeEach(() => {
    sent.length = 0;
    asked.length = 0;
    focused = false;
    stored = [{ endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys }];
});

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

const GOOD = [
    'https://fcm.googleapis.com/fcm/send/abc:def',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAAA',
    'https://web.push.apple.com/QGqwerty',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA%3d',
];
const BAD = [
    'https://evil.test/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com.evil.test/x',
    'https://evil.test/fcm.googleapis.com', 'https://fcm.googleapis.com@evil.test/x', 'https://a:b@fcm.googleapis.com/x', 'https://evilpush.apple.com.test/',
    'https://127.0.0.1/', 'https://xnotify.windows.com/', 'nope', '', null, undefined, 5, {}, [GOOD[0]], `https://fcm.googleapis.com/${'x'.repeat(2000)}`,
];

test('only the push services of the browsers are addresses', () => {
    assert.deepEqual(GOOD.filter((address) => !isPushAddress(address)), []);
    assert.deepEqual(BAD.filter((address) => isPushAddress(address)), []);
});

test('rows that are already stored: other addresses get no request, and at most the ten newest are used', async () => {
    stored = [null, ...BAD.map((endpoint) => ({ endpoint, keys })), ...Array.from({ length: 15 }, (_, i) => ({ endpoint: `${GOOD[0]}${i}`, keys }))];
    const result = await push('like');
    assert.deepEqual(asked, Array.from({ length: 10 }, (_, i) => [`${GOOD[0]}${i + 5}`, true]));
    assert.equal(result.successCount, 10);
});
