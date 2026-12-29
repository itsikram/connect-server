const { prisma } = require('./db');
const { connectRingtoneOf, readConnectEntry } = require('./connectSounds');

const RINGTONE_WEB_SRC = {
  1: '/assets/audio/default-ringtone.mp3',
  2: '/assets/audio/phone-ringtone-bells.mp3',
  3: '/assets/audio/old-telephone.mp3',
  4: '/assets/audio/phone-ringtone-telephone.mp3',
  5: '/assets/audio/phone-ringtone-office.mp3',
};

function normalizeRingtoneId(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) return 1;
  return parsed;
}

function getIncomingCallAlertConfig(ringtoneId) {
  const id = normalizeRingtoneId(ringtoneId);
  return {
    id,
    channelId: `incoming_calls_r${id}_v6`,
    soundName: `ringtone_${id}`,
    iosSound: `ringtone_${id}.mp3`,
    webSrc: RINGTONE_WEB_SRC[id],
  };
}

/**
 * @param {string} profileId - who is being called
 * @param {string} [callerId] - who is calling: a ringtone the callee set for
 *   this connection (chat "User information" → Sounds) wins over their default.
 */
async function getIncomingCallAlertForProfile(profileId, callerId) {
  if (!profileId) return getIncomingCallAlertConfig(1);
  try {
    const id = String(profileId);
    const profile = await prisma.profile.findFirst({
      where: { OR: [{ id }, { user: id }] },
      select: { id: true },
    });
    if (!profile) return getIncomingCallAlertConfig(1);

    const setting = await prisma.setting.findFirst({
      where: { profile: profile.id },
      orderBy: { createdAt: 'asc' },
      select: { ringtone: true, connectChatSettings: true },
    });
    const perConnect = callerId
      ? connectRingtoneOf(readConnectEntry(setting?.connectChatSettings, callerId))
      : null;
    return getIncomingCallAlertConfig(perConnect || setting?.ringtone);
  } catch (error) {
    console.warn('getIncomingCallAlertForProfile failed', error?.message || error);
    return getIncomingCallAlertConfig(1);
  }
}

module.exports = {
  normalizeRingtoneId,
  getIncomingCallAlertConfig,
  getIncomingCallAlertForProfile,
};
