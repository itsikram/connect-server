// Per-connection sounds: each person can pick a calling ringtone and a
// message notification sound for one connection. Both live in the receiver's
// Setting.connectChatSettings[connectId] next to the chat theme, as
// `ringtone` (1-5, or null = use my default) and `notificationSound`
// (one of NOTIFICATION_SOUND_IDS, or null = default).

const NOTIFICATION_SOUND_IDS = ['default', 'chime', 'ping', 'pop', 'bell', 'bubble', 'none'];

const DEFAULT_MESSAGE_WEB_SRC = '/assets/audio/notification_sound.wav';

function normalizeNotificationSoundId(value) {
  const id = String(value || '').trim().toLowerCase();
  return NOTIFICATION_SOUND_IDS.includes(id) ? id : 'default';
}

function connectRingtoneOf(entry) {
  const parsed = Number(entry?.ringtone);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 5 ? parsed : null;
}

function readConnectEntry(connectChatSettings, connectId) {
  if (!connectId) return null;
  let map = connectChatSettings;
  if (typeof map === 'string') {
    try {
      map = JSON.parse(map);
    } catch (_) {
      return null;
    }
  }
  if (!map || typeof map !== 'object') return null;
  const entry = map[String(connectId)];
  return entry && typeof entry === 'object' ? entry : null;
}

/**
 * How a chat push should sound on each platform.
 * - channelId: Android channel (Android 8+ takes the sound from the channel;
 *   the app creates `messages_snd_<id>_v1` with res/raw/msg_<id>.wav).
 * - androidSound / iosSound: pre-Android 8 and APNs sound names.
 * - webSrc / silent: Web Push.
 */
function getMessageAlertConfig(soundId, { expo = false } = {}) {
  const id = normalizeNotificationSoundId(soundId);
  if (id === 'none') {
    return {
      id,
      channelId: 'messages_silent_v1',
      androidSound: null,
      iosSound: null,
      webSrc: null,
      silent: true,
    };
  }
  if (id === 'default') {
    return {
      id,
      channelId: expo ? 'messages_high' : 'messages_chat_peek_v3',
      androidSound: 'default',
      iosSound: 'default',
      webSrc: DEFAULT_MESSAGE_WEB_SRC,
      silent: false,
    };
  }
  return {
    id,
    channelId: `messages_snd_${id}_v1`,
    androidSound: `msg_${id}`,
    iosSound: `msg_${id}.wav`,
    webSrc: `/assets/audio/notify-${id}.wav`,
    silent: false,
  };
}

/**
 * The receiver's sounds for one connection.
 * @returns {Promise<{ ringtone: number|null, notificationSound: string }>}
 */
async function getConnectSoundPrefs(receiverProfileId, connectId) {
  const none = { ringtone: null, notificationSound: 'default' };
  if (!receiverProfileId || !connectId) return none;
  try {
    const { prisma } = require('./db');
    const id = String(receiverProfileId);
    const profile = await prisma.profile.findFirst({
      where: { OR: [{ id }, { user: id }] },
      select: { id: true },
    });
    if (!profile) return none;
    const setting = await prisma.setting.findFirst({
      where: { profile: profile.id },
      orderBy: { createdAt: 'asc' },
      select: { connectChatSettings: true },
    });
    const entry = readConnectEntry(setting?.connectChatSettings, connectId);
    return {
      ringtone: connectRingtoneOf(entry),
      notificationSound: normalizeNotificationSoundId(entry?.notificationSound),
    };
  } catch (error) {
    console.warn('getConnectSoundPrefs failed', error?.message || error);
    return none;
  }
}

const SOUND_KEYS = ['ringtone', 'notificationSound'];

/**
 * Older app builds rewrite connectChatSettings without the sound fields (their
 * normalizer drops unknown keys), which would wipe sounds picked on the web.
 * A key that is missing from an incoming entry keeps its saved value; a key
 * sent as null (newer clients, "use my default") clears it.
 */
function keepConnectSoundFields(previousMap, nextMap) {
  if (!nextMap || typeof nextMap !== 'object' || Array.isArray(nextMap)) return nextMap;
  let prev = previousMap;
  if (typeof prev === 'string') {
    try {
      prev = JSON.parse(prev);
    } catch (_) {
      prev = null;
    }
  }
  if (!prev || typeof prev !== 'object') return nextMap;
  const out = { ...nextMap };
  for (const [connectId, entry] of Object.entries(nextMap)) {
    const before = prev[connectId];
    if (!entry || typeof entry !== 'object' || !before || typeof before !== 'object') continue;
    let merged = null;
    for (const key of SOUND_KEYS) {
      if (!(key in entry) && before[key] != null) {
        merged = merged || { ...entry };
        merged[key] = before[key];
      }
    }
    if (merged) out[connectId] = merged;
  }
  return out;
}

module.exports = {
  keepConnectSoundFields,
  NOTIFICATION_SOUND_IDS,
  normalizeNotificationSoundId,
  connectRingtoneOf,
  readConnectEntry,
  getMessageAlertConfig,
  getConnectSoundPrefs,
};
