// node --test utils/securePushName.test.js
// Everything up to Firebase, Expo and Web Push is real: what is checked here is
// what the phone and the browser get.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const SENDER = 'a'.repeat(24);
const RECEIVER = 'b'.repeat(24);
const sent = { fcm: [], expo: [], web: [], saved: [] };

const stub = (file, exports) => {
  const id = require.resolve(file.startsWith('.') ? path.join(__dirname, file) : file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('firebase-admin', {
  apps: [{}],
  messaging: () => ({
    sendEachForMulticast: async (payload) => {
      sent.fcm.push(payload);
      return { successCount: 1, failureCount: 0, responses: [{ success: true }] };
    },
  }),
});
stub('axios', {
  post: async (url, [message]) => {
    sent.expo.push(message);
    return { data: { data: [{ status: 'ok', id: 't1' }] } };
  },
});
const receiver = { id: RECEIVER, deviceTokens: ['fcm-token', 'ExponentPushToken[abc]'], browserIds: [] };
stub('./db', {
  prisma: {
    profile: { findUnique: async () => receiver, findFirst: async () => receiver },
    notification: { create: async ({ data }) => (sent.saved.push(data), { ...data, _id: 'n1' }) },
  },
  jsonArray: (value) => value || [],
  editProfileJsonArray: async () => {},
  toId: String,
  isValidId: () => true,
});
stub('../config/prisma', { isMySQLReady: () => true });
stub('./webPush', { sendWebPushToProfile: async (to, payload) => void sent.web.push(payload) });
stub('./notificationPrefs', { wantsPushForType: async () => true });
stub('../sockets/presence', { isProfileFocused: () => false });
stub('./secureMessages', { isSecureMessage: (message) => message?.messageType === 'secure' });
stub('./securePushAvatar', { securePushAvatarUrl: async () => 'https://api.test/locked.jpg' });
const sounds = require('./connectSounds');
sounds.getConnectSoundPrefs = async () => ({ notificationSound: 'default' });

const { maskedName } = require('./messagePreview');
const { notifyNewChatMessage } = require('./chatNotifications');

const push = async (messageType) => {
  Object.values(sent).forEach((list) => list.splice(0));
  await notifyNewChatMessage(null, {
    updatedMessage: { _id: `m-${messageType}`, messageType, message: 'hi' },
    senderId: SENDER, receiverId: RECEIVER, senderName: 'Md Ikram', senderPP: 'https://cdn.test/me.jpg',
    senderProfile: { profilePic: 'https://cdn.test/me.jpg' }, room: 'r',
  });
  return { fcm: sent.fcm[0], expo: sent.expo[0], web: sent.web[0], saved: sent.saved[0] };
};

test('only the first three letters of a name are shown', () => {
  assert.equal(maskedName('Md Ikram'), 'Md I•••');
  assert.equal(maskedName('Jihadul Islam'), 'Jih•••');
  assert.equal(maskedName('  Md   Ikram '), 'Md I•••');
  // Always hides at least one letter.
  assert.equal(maskedName('Ali'), 'Al•••');
  assert.equal(maskedName('Jo'), 'J•••');
  assert.equal(maskedName('J'), '•••');
  assert.equal(maskedName(''), '');
  assert.equal(maskedName(null), '');
  // Vowel signs stay with their letter.
  assert.equal(maskedName('রাফিদ'), 'রাফি•••');
  assert.equal(maskedName('👨‍👩‍👧 Rahman'), '👨‍👩‍👧 Ra•••');
});

test('a secure message shows the short name on phones and in browsers', async () => {
  const { fcm, expo, web, saved } = await push('secure');
  for (const [where, message] of Object.entries({ expo, web })) assert.equal(message.title, 'Md I•••', where);
  assert.equal(fcm.data.title, 'Md I•••');
  assert.equal(fcm.apns.payload.aps.alert.title, 'Md I•••', 'iPhone');
  for (const data of [fcm.data, expo.data]) {
    // The installed app: `senderName || title` in the notification,
    // `senderName || connectName` as the name of the chat a tap opens.
    assert.equal(data.senderName || data.title, 'Md I•••');
    assert.equal(data.senderName || data.connectName, 'Md Ikram');
    assert.ok(Object.values(data).every((value) => typeof value === 'string'));
  }
  assert.equal(saved.title, 'Md Ikram', 'the bell inside Connect keeps the full name');
});

test('other messages keep the full name', async () => {
  const { fcm, expo, web } = await push('text');
  assert.deepEqual([fcm.data.title, fcm.data.senderName, expo.title, web.title], Array(4).fill('Md Ikram'));
  assert.ok(!('connectName' in fcm.data));
});
