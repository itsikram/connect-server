// Single fan-out for "new chat message" notifications, shared by the socket
// and HTTP send paths so web and mobile always get the same alerts.
//   1) Mobile: FCM / Expo push (visible notification + tap data)
//   2) Web: bell-feed record + socket `newNotification` + Web Push (VAPID)
const { prisma, jsonArray } = require('./db');
const { sendChatMessageDataPush } = require('./pushNotifications');
const { messagePreview, maskedName } = require('./messagePreview');
const { wantsPushForType } = require('./notificationPrefs');
const { getConnectSoundPrefs, getMessageAlertConfig } = require('./connectSounds');
const { isSecureMessage } = require('./secureMessages');
const { securePushAvatarUrl } = require('./securePushAvatar');

// messageId -> timestamp; guards against a double fan-out for one message.
const recentlyNotified = new Map();
const DEDUP_WINDOW_MS = 60 * 1000;

async function notifyNewChatMessage(io, {
  updatedMessage,
  senderId,
  receiverId,
  senderName,
  senderPP,
  senderProfile,
  room,
}) {
  if (!updatedMessage || !senderId || !receiverId) return;
  if (String(receiverId) === String(senderId)) return;
  // Call logs ("call ended") never push; missed calls are pushed by callingSocket.
  if (updatedMessage.messageType === 'call') return;

  const messageId = String(updatedMessage._id || '');
  const now = Date.now();
  for (const [id, ts] of recentlyNotified.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) recentlyNotified.delete(id);
  }
  if (messageId && recentlyNotified.has(messageId)) return;
  if (messageId) recentlyNotified.set(messageId, now);

  const preview = messagePreview(updatedMessage);
  // The sound the receiver picked for this sender (chat → User information → Sounds).
  const { notificationSound } = await getConnectSoundPrefs(receiverId, senderId);
  const webAlert = getMessageAlertConfig(notificationSound);
  // Secure messages show the sender's photo blurred under a lock, and only the
  // first letters of the name.
  const isSecure = isSecureMessage(updatedMessage);
  const secureName = isSecure ? maskedName(senderName) : '';
  const securePic = isSecure
    ? await securePushAvatarUrl(senderId, senderProfile?.profilePic || senderPP)
    : '';

  // 1) Mobile push (independent of the web path so one failing never blocks the other)
  try {
    // Skipped when the receiver turned off message push in Notification settings.
    const result = (await wantsPushForType(receiverId, 'message')) && await sendChatMessageDataPush(receiverId, {
      senderId,
      updatedMessage,
      senderName,
      senderPP,
      pushImage: securePic,
      pushTitle: secureName,
      connectProfile: senderProfile,
      room,
      notificationSound,
    });
    console.log('[FCM chat] push result', {
      receiverId: String(receiverId),
      messageId,
      successCount: result?.successCount,
      failureCount: result?.failureCount,
    });
  } catch (e) {
    console.error('[FCM chat] push failed:', e?.message || e);
  }

  // 2) Web: bell feed + socket + Web Push
  try {
    const { saveNotification } = require('../controllers/notificationController');
    const receiverProfile = await prisma.profile.findUnique({
      where: { id: String(receiverId) },
      select: { browserIds: true },
    });
    const activeBrowserIds =
      jsonArray(receiverProfile?.browserIds)
        .filter((browser) => browser.isActive)
        ?.map((browser) => browser.browserId) || [];

    await saveNotification(io, {
      receiverId,
      title: senderName,
      text: `${senderName}: ${preview}`,
      // OS notification shows the sender as the title, so the body is just the preview.
      pushBody: preview,
      // One OS notification per conversation (latest message replaces older ones).
      pushTag: `chat-${String(senderId)}`,
      link: `/message/${senderId}`,
      icon: senderPP,
      pushIcon: securePic,
      pushTitle: secureName,
      type: 'message',
      browserIds: activeBrowserIds,
      pushSound: webAlert.webSrc,
      pushSilent: webAlert.silent,
      data: {
        senderId: String(senderId),
        receiverId: String(receiverId),
        messageId,
        room,
        senderName,
        senderProfilePic: senderPP,
      },
    });
  } catch (e) {
    console.error('[web chat] notification failed:', e?.message || e);
  }
}

module.exports = { notifyNewChatMessage };
