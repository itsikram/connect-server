const { prisma, isValidId } = require('./db');
const { createLimit } = require('./limits');
const { isBlockedBetween } = require('./blocks');

const findBumpProfile = (id) =>
  prisma.profile.findUnique({ where: { id }, select: { id: true, fullName: true, profilePic: true } });
const { sendPushToProfile } = require('./pushNotifications');
const { sendWebPushToProfile } = require('./webPush');

// A bump shakes the screen of the other person or is a push. The button waits
// 3 seconds; the same person feels one every 5.
const bumpsToOne = createLimit({ windowMs: 5000, max: 1 });
const bumpsToAll = createLimit({ windowMs: 60 * 1000, max: 20 });

const mayBump = async (fromId, toId) => {
  const [connects, blocked] = await Promise.all([
    prisma.profileConnect.count({ where: { profile: fromId, connect: toId } }),
    isBlockedBetween(fromId, toId),
  ]);
  return connects > 0 && !blocked;
};

/**
 * Deliver a bump to a connect: realtime socket + native/web push.
 * Throws when the database can't tell whether the two are connects.
 * @returns {{ ok: boolean, skipped?: boolean, reason?: string }}
 */
async function sendBump(io, { connectProfile, myProfile }) {
  // Only an id of a person: the name of any other room would reach everybody in it.
  if (!isValidId(connectProfile) || !isValidId(myProfile)) {
    return { ok: false, reason: 'missing_ids' };
  }
  const toId = connectProfile;
  const fromId = myProfile;
  if (toId === fromId) {
    return { ok: false, reason: 'self' };
  }
  // Counted before the first wait, so that many at once don't slip through.
  const pair = `${fromId}:${toId}`;
  if (!bumpsToOne(pair)) {
    return { ok: true, skipped: true };
  }
  if (!bumpsToAll(fromId)) {
    bumpsToOne(pair, -1);
    return { ok: false, reason: 'too_many' };
  }
  if (!(await mayBump(fromId, toId))) {
    return { ok: false, reason: 'not_connected' };
  }

  const [connectProfileData, myProfileData] = await Promise.all([
    findBumpProfile(toId),
    findBumpProfile(fromId),
  ]);

  if (!myProfileData) {
    return { ok: false, reason: 'sender_not_found' };
  }

  const senderName = myProfileData.fullName || 'Someone';
  const senderPic = myProfileData.profilePic || '';
  const chatLink = `/message/${fromId}`;
  const payload = {
    type: 'bump',
    senderId: fromId,
    connectProfileData,
    myProfileData,
  };

  let recipientOnline = false;
  if (io) {
    try {
      const room = io.sockets?.adapter?.rooms?.get(toId);
      recipientOnline = !!(room && room.size > 0);
    } catch (_e) {
      recipientOnline = false;
    }
    io.to(toId).emit('bumpUser', payload);
  }

  // Online connects already got the live socket event — extra push caused
  // duplicate alerts in the open tab.
  if (!recipientOnline) {
    try {
      await sendPushToProfile(toId, {
        title: 'You were bumped!',
        body: `${senderName} bumped you`,
        image: senderPic,
        data: {
          type: 'bump',
          senderId: fromId,
          callerName: senderName,
          url: chatLink,
          link: chatLink,
        },
      });
    } catch (_e) {}

    try {
      await sendWebPushToProfile(toId, {
        title: 'You were bumped!',
        body: `${senderName} bumped you`,
        type: 'bump',
        tag: `bump-${fromId}`,
        link: chatLink,
        icon: senderPic || undefined,
        sound: '/assets/audio/notification_sound.wav',
        vibrate: [80, 40, 140, 40, 80],
        urgency: 'high',
        ttl: 60,
        data: {
          type: 'bump',
          senderId: fromId,
          senderName,
          url: chatLink,
          link: chatLink,
        },
      });
    } catch (_e) {}
  }

  return { ok: true };
}

module.exports = { sendBump };
