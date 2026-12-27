// Apple call pushes: the sender against a stand-in for Apple's servers (two
// local HTTP/2 servers, the real one and the test one), and the way an
// incoming call uses it (utils/pushNotifications.js with the database, Expo
// and Firebase stubbed). Run: node --test utils/apnsVoip.test.js
process.env.CALL_RING_TIMEOUT_MS = '60000';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http2 = require('node:http2');
const path = require('node:path');
const jwt = require('jsonwebtoken');

// ------------------------------------------------------------ stand-in Apple
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' });

const makeApple = () => {
    const apple = { requests: [], answer: () => ({ status: 200 }), server: http2.createServer() };
    apple.server.on('stream', (stream, headers) => {
        let body = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => { body += chunk; });
        stream.on('end', () => {
            const request = { headers, token: String(headers[':path']).split('/').pop(), body: JSON.parse(body) };
            apple.requests.push(request);
            const { status, reason } = apple.answer(request);
            stream.respond({ ':status': status });
            stream.end(reason ? JSON.stringify({ reason }) : '');
        });
    });
    return apple;
};
const real = makeApple();
const sandbox = makeApple();

const configure = () => {
    process.env.APNS_KEY_ID = 'KEY1234567';
    process.env.APNS_TEAM_ID = 'TEAM123456';
    process.env.APNS_KEY = KEY_PEM.replace(/\n/g, '\\n');
    process.env.APNS_HOST = `http://127.0.0.1:${real.server.address().port}`;
    process.env.APNS_SANDBOX_HOST = `http://127.0.0.1:${sandbox.server.address().port}`;
};
const unconfigure = () => {
    delete process.env.APNS_KEY_ID;
    delete process.env.APNS_TEAM_ID;
    delete process.env.APNS_KEY;
};
const reset = () => {
    for (const apple of [real, sandbox]) {
        apple.requests.length = 0;
        apple.answer = () => ({ status: 200 });
    }
};

// --------------------------------------------- stubs for pushNotifications.js
const stub = (request, exports) => {
    const resolved = require.resolve(request.startsWith('.') ? path.join(__dirname, request) : request);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

const profile = { id: 'p1', deviceTokens: [] };
const expoMessages = [];
const fcmSends = [];

stub('./db', {
    prisma: { profile: { findFirst: async () => ({ ...profile }) } },
    jsonArray: (value) => (Array.isArray(value) ? value : []),
    editProfileJsonArray: async (_id, field, change) => {
        profile[field] = change(profile[field]);
        return profile[field];
    },
    toId: String,
});
stub('firebase-admin', {
    apps: [{}],
    messaging: () => ({
        sendEachForMulticast: async (message) => {
            fcmSends.push(message);
            return {
                successCount: message.tokens.length,
                failureCount: 0,
                responses: message.tokens.map(() => ({ success: true })),
            };
        },
    }),
});
stub('axios', {
    post: async (_url, messages) => {
        expoMessages.push(...messages);
        return { data: { data: messages.map(() => ({ status: 'ok' })) } };
    },
});
stub('./ringtone', {
    getIncomingCallAlertForProfile: async () => ({
        id: 2, channelId: 'incoming_calls_r2_v6', iosSound: 'ringtone_2.mp3', soundName: 'ringtone_2',
    }),
});
stub('./connectSounds', { getMessageAlertConfig: async () => ({}), normalizeNotificationSoundId: (id) => id });
stub('./messagePreview', { messagePreview: () => '' });
stub('./pushImage', { resolvePushImageUrl: async () => null, lookupSenderImage: async () => null });
let focused = false;
stub('../sockets/presence', { isProfileFocused: () => focused });

const apnsVoip = require('./apnsVoip');
const { sendPushToProfile } = require('./pushNotifications');

const HEX_A = 'a1'.repeat(32);
const HEX_B = 'b2'.repeat(32);
const IPHONE = 'ExponentPushToken[iphone-one]';
const ANDROID = 'fcm-android-registration-token';
const callData = {
    type: 'incoming_call', isAudio: 'true', callerId: 'c1', callerName: 'Cleo', callerProfilePic: '', channelName: 'c1-p1-77',
};
const incomingCall = { title: 'Incoming audio call', body: 'Cleo is calling', data: callData };

test.before(async () => {
    await Promise.all([real, sandbox].map((apple) => new Promise((resolve) => apple.server.listen(0, '127.0.0.1', resolve))));
});

test.after(() => {
    apnsVoip.closeSessions();
    real.server.close();
    sandbox.server.close();
});

test.beforeEach(() => {
    reset();
    configure();
    apnsVoip.closeSessions();
    expoMessages.length = 0;
    fcmSends.length = 0;
});

// ------------------------------------------------------------------- parsing
test('device token entries are told apart', () => {
    const { ordinary, voip } = apnsVoip.splitDeviceTokens([
        IPHONE, `apnsvoip:${HEX_A.toUpperCase()};${IPHONE}`, ANDROID, `apnsvoip:${HEX_B}`, 'apnsvoip:not-hex',
    ]);
    assert.deepEqual(ordinary, [IPHONE, ANDROID]);
    assert.deepEqual(voip.map((entry) => [entry.token, entry.paired]), [[HEX_A, IPHONE], [HEX_B, ''], ['', '']]);
    assert.equal(voip[0].raw, `apnsvoip:${HEX_A.toUpperCase()};${IPHONE}`);
    assert.deepEqual(apnsVoip.ordinaryDeviceTokens([IPHONE, `apnsvoip:${HEX_A}`, null]), [IPHONE, null]);
    assert.equal(apnsVoip.parseVoipDeviceToken(IPHONE), null);
});

// -------------------------------------------------------------------- sender
test('a call push goes to Apple signed, as a voip push for the app, and expires with the ring', async () => {
    const [entry] = apnsVoip.splitDeviceTokens([`apnsvoip:${HEX_A};${IPHONE}`]).voip;
    const before = Math.floor(Date.now() / 1000);
    const result = await apnsVoip.sendCallPush([entry], { ...callData, accountId: 'p1' }, { ringSeconds: 60 });
    assert.deepEqual(result, { sent: [entry], failed: [], invalid: [] });
    assert.equal(sandbox.requests.length, 0);
    assert.equal(real.requests.length, 1);

    const { headers, token, body } = real.requests[0];
    assert.equal(headers[':method'], 'POST');
    assert.equal(token, HEX_A);
    assert.equal(headers['apns-push-type'], 'voip');
    assert.equal(headers['apns-topic'], 'com.connect.app.voip');
    assert.equal(headers['apns-priority'], '10');
    const expires = Number(headers['apns-expiration']);
    assert.ok(expires >= before + 60 && expires <= before + 62, `expires ${expires - before}s after sending`);

    const signed = String(headers.authorization).replace(/^bearer /, '');
    const claims = jwt.verify(signed, PUBLIC_PEM, { algorithms: ['ES256'] });
    assert.equal(claims.iss, 'TEAM123456');
    assert.equal(jwt.decode(signed, { complete: true }).header.kid, 'KEY1234567');

    assert.deepEqual(body, {
        aps: {}, ringSeconds: '60', type: 'incoming_call', isAudio: 'true', callerId: 'c1', callerName: 'Cleo',
        callerProfilePic: '', channelName: 'c1-p1-77', accountId: 'p1',
    });
});

test('the sign-in token is reused, and made again when Apple says it expired', async () => {
    const [entry] = apnsVoip.splitDeviceTokens([`apnsvoip:${HEX_A}`]).voip;
    await apnsVoip.sendCallPush([entry], callData);
    await apnsVoip.sendCallPush([entry], callData);
    assert.equal(real.requests[0].headers.authorization, real.requests[1].headers.authorization);

    let refused = false;
    real.answer = () => {
        if (refused) return { status: 200 };
        refused = true;
        return { status: 403, reason: 'ExpiredProviderToken' };
    };
    const result = await apnsVoip.sendCallPush([entry], callData);
    assert.equal(result.sent.length, 1);
    assert.equal(real.requests.length, 4);
});

test('an address for Apple\'s test host is found there, and that is remembered', async () => {
    const [entry] = apnsVoip.splitDeviceTokens([`apnsvoip:${HEX_B}`]).voip;
    real.answer = () => ({ status: 400, reason: 'BadDeviceToken' });
    const first = await apnsVoip.sendCallPush([entry], callData);
    assert.equal(first.sent.length, 1);
    assert.equal(real.requests.length, 1);
    assert.equal(sandbox.requests.length, 1);

    await apnsVoip.sendCallPush([entry], callData);
    assert.equal(real.requests.length, 1, 'the second call goes straight to the test host');
    assert.equal(sandbox.requests.length, 2);
});

test('an address Apple no longer knows is reported for removal', async () => {
    const [entry] = apnsVoip.splitDeviceTokens([`apnsvoip:${'c3'.repeat(32)};${IPHONE}`]).voip;
    real.answer = () => ({ status: 410, reason: 'Unregistered' });
    const result = await apnsVoip.sendCallPush([entry], callData);
    assert.deepEqual(result, { sent: [], failed: [entry], invalid: [entry.raw] });
    assert.equal(sandbox.requests.length, 0);

    // Wrong on both hosts: also gone.
    const [other] = apnsVoip.splitDeviceTokens([`apnsvoip:${'d4'.repeat(32)}`]).voip;
    real.answer = () => ({ status: 400, reason: 'BadDeviceToken' });
    sandbox.answer = () => ({ status: 400, reason: 'BadDeviceToken' });
    assert.deepEqual((await apnsVoip.sendCallPush([other], callData)).invalid, [other.raw]);
});

test('a phone listed twice gets one push; a refusal that is Apple\'s fault removes nothing', async () => {
    const { voip } = apnsVoip.splitDeviceTokens([`apnsvoip:${HEX_A};${IPHONE}`, `apnsvoip:${HEX_A};ExponentPushToken[old]`]);
    const twice = await apnsVoip.sendCallPush(voip, callData);
    assert.equal(real.requests.length, 1);
    assert.equal(twice.sent.length, 2);

    real.answer = () => ({ status: 503, reason: 'ServiceUnavailable' });
    const down = await apnsVoip.sendCallPush(voip, callData);
    assert.equal(down.failed.length, 2);
    assert.deepEqual(down.invalid, []);
});

test('without a key nothing is sent', async () => {
    unconfigure();
    assert.equal(apnsVoip.isConfigured(), false);
    const { voip } = apnsVoip.splitDeviceTokens([`apnsvoip:${HEX_A};${IPHONE}`]);
    assert.deepEqual(await apnsVoip.sendCallPush(voip, callData), { sent: [], failed: voip, invalid: [] });
    assert.equal(real.requests.length + sandbox.requests.length, 0);
});

// ------------------------------------------------------------ incoming calls
test('incoming call: the iPhone gets the call push only, Android its usual push', async () => {
    profile.deviceTokens = [IPHONE, ANDROID, `apnsvoip:${HEX_A};${IPHONE}`];
    const result = await sendPushToProfile('p1', incomingCall);

    assert.equal(real.requests.length, 1);
    const { body } = real.requests[0];
    assert.equal(body.channelName, 'c1-p1-77');
    assert.equal(body.accountId, 'p1');
    assert.equal(body.ringtoneId, '2');
    assert.equal(body.ringSeconds, '60');

    assert.deepEqual(expoMessages, [], 'no ordinary notification beside the call screen');
    assert.equal(fcmSends.length, 1);
    assert.deepEqual(fcmSends[0].tokens, [ANDROID]);
    assert.equal(result.callPushes, 1);
    assert.equal(result.successCount, 2);
    assert.deepEqual(profile.deviceTokens, [IPHONE, ANDROID, `apnsvoip:${HEX_A};${IPHONE}`]);
});

test('incoming call: when Apple refuses the call push, the iPhone gets the ordinary notification', async () => {
    const entry = `apnsvoip:${HEX_A};${IPHONE}`;
    profile.deviceTokens = [IPHONE, entry];
    real.answer = () => ({ status: 410, reason: 'Unregistered' });
    await sendPushToProfile('p1', incomingCall);

    assert.equal(expoMessages.length, 1);
    assert.equal(expoMessages[0].to, IPHONE);
    assert.equal(expoMessages[0].data.channelName, 'c1-p1-77');
    assert.deepEqual(profile.deviceTokens, [IPHONE], 'the dead call push address is removed');
});

test('incoming call without a key: as before, and the call push address is never given to Firebase', async () => {
    unconfigure();
    profile.deviceTokens = [IPHONE, ANDROID, `apnsvoip:${HEX_A};${IPHONE}`];
    await sendPushToProfile('p1', incomingCall);

    assert.equal(real.requests.length + sandbox.requests.length, 0);
    assert.deepEqual(expoMessages.map((message) => message.to), [IPHONE]);
    assert.deepEqual(fcmSends.map((send) => send.tokens), [[ANDROID]]);
});

test('Connect open on another device: calls and missed calls still go out, other pushes do not', async () => {
    unconfigure();
    profile.deviceTokens = [ANDROID];
    focused = true;
    try {
        await sendPushToProfile('p1', incomingCall);
        // missed_call is what stops the ringing on a phone where Connect is closed.
        await sendPushToProfile('p1', { title: 'Missed audio call', body: 'x', data: { type: 'missed_call', callerId: 'c1' } });
        await sendPushToProfile('p1', { title: 'New like', body: 'x', data: { type: 'like' } });
    } finally {
        focused = false;
    }
    assert.deepEqual(fcmSends.map((send) => send.data.type), ['incoming_call', 'missed_call']);
});

test('answered on another device: every phone but that one, short-lived, silent on an iPhone', async () => {
    unconfigure();
    profile.deviceTokens = [ANDROID, 'other-phone-token', IPHONE];
    await sendPushToProfile('p1', {
        title: 'Call answered', body: 'Audio call from Cleo', exceptToken: ANDROID,
        data: { type: 'missed_call', callHandled: 'answered', callerId: 'c1', channelName: 'c1-p1-9' },
    });
    assert.deepEqual(fcmSends.map((send) => send.tokens), [['other-phone-token']]);
    const [send] = fcmSends;
    assert.equal(send.notification, undefined, 'data only, so the app always gets it');
    assert.equal(send.data.callHandled, 'answered');
    assert.equal(send.data.title, 'Call answered');
    assert.equal(send.android.ttl, 60000);
    assert.deepEqual(send.apns.payload, { aps: { 'content-available': 1 } });
    assert.equal(expoMessages.length, 1);
    assert.equal(expoMessages[0].to, IPHONE);
    assert.equal(expoMessages[0].title, undefined);
    assert.equal(expoMessages[0].sound, undefined);
});

test('other pushes never use the call push address', async () => {
    profile.deviceTokens = [IPHONE, ANDROID, `apnsvoip:${HEX_A};${IPHONE}`];
    await sendPushToProfile('p1', {
        title: 'Missed audio call', body: 'Cleo tried to reach you', data: { type: 'missed_call', callerId: 'c1' },
    });
    assert.equal(real.requests.length + sandbox.requests.length, 0);
    assert.deepEqual(expoMessages.map((message) => message.to), [IPHONE]);
    for (const send of fcmSends) assert.deepEqual(send.tokens, [ANDROID]);
});
