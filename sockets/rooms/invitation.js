// What an invitation to a game brings to the invited person besides the ring
// on their open screens: an entry in the bell, a notification in the browser
// and on the phone, and a message from the host in their inbox. The same for
// every game; each game's store.js says what it is called.
//
// The caller has checked who may invite whom and how often (../ludo/guard.js).

/** Messages of this type are written here alone (utils/chatRules.js refuses them from clients). */
const GAME_MESSAGE = "game";
const LIVE_SITE = "https://connect-bd.online";

/** Where a link in a message leads: the website, also from inside the apps. */
const siteAddress = () => {
  for (const address of [process.env.CLIENT_URL, process.env.FRONTEND_URL]) {
    try {
      const { protocol, origin } = new URL(String(address || "").split(",")[0].trim());
      if (protocol === "https:" || protocol === "http:") return origin;
    } catch (_e) {
      // Not set, or not an address: the next one.
    }
  }
  return LIVE_SITE;
};

// The first line stands alone in lists; apps that know no invitations show both.
const inviteText = (title, link) => `🎲 Let's play ${title}!\nTap to join my game: ${siteAddress()}${link}`;

// One message for each game and person, however often the host asks again.
const tempIdOf = ({ game, gameId, to }) => `game-invite:${game}:${gameId}:${to}`;
const writing = new Set();

/** Puts the invitation into the chat of the two, as a message from the host. */
const writeToInbox = async (io, { game, title, link, from, to, gameId }) => {
  const { prisma } = require("../../utils/db");
  const { knowEachOther, sendLimitReason, REMINDER_OMIT } = require("../../utils/chatRules");
  const { senderDisplayName } = require("../../utils/messagePreview");
  const { deliverIfReceiverOnline } = require("../../utils/messageStatus");
  const config = require("../../config/config.json");
  if (!from || from === to) return null;
  const tempId = tempIdOf({ game, gameId, to });
  if (writing.has(tempId)) return null;
  writing.add(tempId);
  try {
    const [there, sender, known] = await Promise.all([
      prisma.message.findFirst({ where: { senderId: from, tempId }, select: { id: true } }),
      prisma.profile.findUnique({
        where: { id: from },
        // Public fields only: the receiver may be a stranger.
        select: {
          id: true, _id: true, fullName: true, displayName: true, username: true, nickname: true, profilePic: true,
          isVerified: true, isOfficial: true, isActive: true, lastActive: true,
          userDoc: { select: { id: true, firstName: true, surname: true } },
        },
      }),
      knowEachOther(from, to),
    ]);
    // The same limits as for any other message, above all to new people.
    if (there || !sender || sendLimitReason(from, to, known)) return null;
    const { userDoc, ...profile } = sender;
    profile.user = userDoc || null;
    const room = [from, to].sort().join("_");
    const message = await prisma.message.create({
      data: {
        room,
        senderId: from,
        receiverId: to,
        message: inviteText(title, link),
        messageType: GAME_MESSAGE,
        tempId,
        reacts: [],
        // No mail about it later: by then the game is over.
        unseenReminderEmailSentAt: new Date(),
      },
      omit: REMINDER_OMIT,
    });
    const senderName = senderDisplayName(profile);
    const senderPP = profile.profilePic || config?.defaultProfile;
    const updatedMessage = { ...message, parent: null, senderName, senderPP };
    const payload = { updatedMessage, senderName, senderPP, chatPage: true, isRealTime: true, tempId };
    // The same events as for a message somebody typed (../messageSocket.js).
    io?.to?.(room)?.emit("newMessage", payload);
    io?.to?.(from)?.emit("messageSent", payload);
    io?.to?.(to)?.emit("newMessageToUser", {
      updatedMessage,
      senderName,
      senderPP,
      chatPage: false,
      connectProfile: profile,
      isRealTime: true,
    });
    deliverIfReceiverOnline(io, updatedMessage).catch(() => {});
    return updatedMessage;
  } finally {
    writing.delete(tempId);
  }
};

/**
 * game: its key ("ludo"); title: what people call it ("Ludo").
 * notification: what saveNotification() takes; its data has gameId and by.
 * Nothing here may stop the game: whatever fails is left out.
 */
const announceInvite = async (io, { game, title, notification }) => {
  const { saveNotification } = require("../../controllers/notificationController");
  const { sendPushToProfile } = require("../../utils/pushNotifications");
  const { receiverId, link, type, text, icon, data } = notification;
  const steps = [
    // The bell and the browser.
    () => saveNotification(io, notification),
    // The phone, also when the app is closed. `link` is where a tap leads.
    () =>
      sendPushToProfile(receiverId, {
        title: notification.title,
        body: text,
        image: icon || undefined,
        data: { type, game, gameId: String(data.gameId), link, senderId: String(data.by || "") },
      }),
    () => writeToInbox(io, { game, title, link, from: String(data.by || ""), to: String(receiverId), gameId: String(data.gameId) }),
  ];
  const done = await Promise.allSettled(steps.map(async (step) => step()));
  done.forEach((one, index) => {
    if (one.status === "rejected") {
      console.warn(`[invitation] ${["bell", "phone", "inbox"][index]} failed:`, one.reason?.message || one.reason);
    }
  });
};

module.exports = { announceInvite, writeToInbox, inviteText, siteAddress, GAME_MESSAGE };
