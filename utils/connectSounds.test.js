// Per-connection ringtone + message sound lookups, with the database stubbed.
// Run: node --test utils/connectSounds.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const settings = {
  // callee p1: default ringtone 2; picked ringtone 4 and "chime" for caller c1,
  // muted messages from c2, and an invalid entry for c3.
  p1: {
    ringtone: 2,
    connectChatSettings: {
      c1: { themeId: 'classic', ringtone: 4, notificationSound: 'chime' },
      c2: { notificationSound: 'none' },
      c3: { ringtone: 99, notificationSound: 'nope' },
    },
  },
  // p2 stored the map as a JSON string (older writes).
  p2: { ringtone: 3, connectChatSettings: JSON.stringify({ c1: { ringtone: 5 } }) },
};

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
stub('./db', {
  prisma: {
    profile: { findFirst: async ({ where }) => ({ id: where.OR[0].id }) },
    setting: { findFirst: async ({ where }) => settings[where.profile] || null },
  },
});

const {
  getConnectSoundPrefs,
  getMessageAlertConfig,
  keepConnectSoundFields,
  normalizeNotificationSoundId,
} = require('./connectSounds');
const { getIncomingCallAlertForProfile } = require('./ringtone');

test('caller-specific ringtone wins over the default', async () => {
  const alert = await getIncomingCallAlertForProfile('p1', 'c1');
  assert.equal(alert.id, 4);
  assert.equal(alert.soundName, 'ringtone_4');
  assert.equal(alert.channelId, 'incoming_calls_r4_v6');
});

test('no entry, an invalid entry or no caller falls back to the default ringtone', async () => {
  assert.equal((await getIncomingCallAlertForProfile('p1', 'c2')).id, 2);
  assert.equal((await getIncomingCallAlertForProfile('p1', 'c3')).id, 2);
  assert.equal((await getIncomingCallAlertForProfile('p1')).id, 2);
  assert.equal((await getIncomingCallAlertForProfile('nobody', 'c1')).id, 1);
});

test('a JSON-string map is read too', async () => {
  assert.equal((await getIncomingCallAlertForProfile('p2', 'c1')).id, 5);
});

test('message sound prefs per connection', async () => {
  assert.deepEqual(await getConnectSoundPrefs('p1', 'c1'), { ringtone: 4, notificationSound: 'chime' });
  assert.deepEqual(await getConnectSoundPrefs('p1', 'c2'), { ringtone: null, notificationSound: 'none' });
  assert.deepEqual(await getConnectSoundPrefs('p1', 'c3'), { ringtone: null, notificationSound: 'default' });
  assert.deepEqual(await getConnectSoundPrefs('p1', 'zz'), { ringtone: null, notificationSound: 'default' });
  assert.deepEqual(await getConnectSoundPrefs('', 'c1'), { ringtone: null, notificationSound: 'default' });
});

test('message alert config per sound', () => {
  assert.equal(normalizeNotificationSoundId('CHIME'), 'chime');
  assert.equal(normalizeNotificationSoundId('x'), 'default');

  const chime = getMessageAlertConfig('chime');
  assert.equal(chime.channelId, 'messages_snd_chime_v1');
  assert.equal(chime.androidSound, 'msg_chime');
  assert.equal(chime.iosSound, 'msg_chime.wav');
  assert.equal(chime.webSrc, '/assets/audio/notify-chime.wav');

  const silent = getMessageAlertConfig('none');
  assert.equal(silent.silent, true);
  assert.equal(silent.iosSound, null);
  assert.equal(silent.channelId, 'messages_silent_v1');

  // Default keeps today's channels, so nothing changes for people who never pick a sound.
  assert.equal(getMessageAlertConfig('default').channelId, 'messages_chat_peek_v3');
  assert.equal(getMessageAlertConfig(undefined, { expo: true }).channelId, 'messages_high');
});

test('a save without the sound keys (older app) keeps the saved sounds', () => {
  const saved = { c1: { themeId: 'love', ringtone: 3, notificationSound: 'pop' }, c2: { ringtone: 2 } };
  const fromOldApp = { c1: { themeId: 'classic' }, c2: { themeId: 'classic' }, c3: { themeId: 'night' } };
  assert.deepEqual(keepConnectSoundFields(saved, fromOldApp), {
    c1: { themeId: 'classic', ringtone: 3, notificationSound: 'pop' },
    c2: { themeId: 'classic', ringtone: 2 },
    c3: { themeId: 'night' },
  });
  // Newer clients send null to clear a choice: that wins.
  const cleared = { c1: { themeId: 'love', ringtone: null, notificationSound: null } };
  assert.deepEqual(keepConnectSoundFields(saved, cleared), cleared);
  // A JSON-string previous map and junk input are handled.
  assert.deepEqual(keepConnectSoundFields(JSON.stringify(saved), { c2: {} }), { c2: { ringtone: 2 } });
  assert.deepEqual(keepConnectSoundFields(null, { c1: {} }), { c1: {} });
});
