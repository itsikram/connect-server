const { prisma, isValidId, jsonArray } = require("../utils/db");
const { wantsPushForType } = require("../utils/notificationPrefs");
const { isMySQLReady } = require("../config/prisma");
const { sendPushToProfile } = require("../utils/pushNotifications");
const { sendWebPushToProfile } = require("../utils/webPush");
const { getPostId, postLink } = require("../utils/getPostId");
const { browserRoom } = require("../sockets/socketAuth");
const { personId, mayReach } = require("../utils/chatRules");
const { createLimit } = require("../utils/limits");

// Normal use: two or three phones per person; an iPhone has a second entry for
// calls (utils/apnsVoip.js). The ones registered first leave.
const MAX_DEVICE_TOKENS = 10;
// Firebase tokens have about 200 characters today and may get up to 4096.
const MAX_TOKEN_LENGTH = 4096;
// Normal use: a try after setting up a phone.
const mayTestPush = createLimit({ windowMs: 60 * 60 * 1000, max: 5 });
const textOf = (value) => (typeof value === "string" ? value.trim() : "");

const NOTIFICATION_SELECT = {
  id: true,
  _id: true,
  receiverId: true,
  text: true,
  title: true,
  icon: true,
  link: true,
  type: true,
  data: true,
  isSeen: true,
  timestamp: true,
};

// Game invite filter on the Json `data` column ("data.gameId" in Mongo).
function inviteFilter(profileId, type, gameId, inviterId) {
  const and = [{ data: { path: "$.gameId", equals: String(gameId) } }];
  if (inviterId) and.push({ data: { path: "$.inviterId", equals: String(inviterId) } });
  return { receiverId: String(profileId), type, AND: and };
}

const VALID_POST_LINK = /^\/post\/([a-f0-9]{24})$/i;
const OBJECT_ID_IN_TEXT = /([a-f0-9]{24})/i;

function sanitizeNotificationLink(link, data = {}) {
  if (!link || typeof link !== "string") return "/";

  if (VALID_POST_LINK.test(link)) return link;

  const postId = getPostId(data.postId);
  if (link.startsWith("/post/") && /^[a-f0-9]{24}$/i.test(postId)) {
    return postLink(postId);
  }

  if (link.startsWith("/post/")) {
    const match = link.match(OBJECT_ID_IN_TEXT);
    if (match) return `/post/${match[1]}`;
  }

  return link;
}

exports.notificationSocket = async (io, socket, profileId) => {
  // Always this socket's own notifications; an id in the event is not looked at.
  socket.on("fetchNotifications", async () => {
    // Clients can emit this while MongoDB is still connecting; with
    // bufferCommands disabled the query throws, and an unhandled rejection
    // here used to crash the whole API process.
    if (!profileId || !isMySQLReady()) return;
    try {
      let notificaitons = await prisma.notification.findMany({
        where: { receiverId: String(profileId) },
        take: 25,
        orderBy: { timestamp: "desc" },
      });
      io.to(String(profileId)).emit("oldNotifications", notificaitons.reverse());
    } catch (err) {
      console.error("[fetchNotifications] failed:", err.message);
    }
  });

  return () => {
    socket.off("fetchNotifications");
  };
};

exports.saveNotification = async (io, data) => {
  try {
  let receiverId = data?.receiverId != null ? String(data.receiverId) : "";
  if (!receiverId) return null;
  let notificationText = data.text || "";
  let notificationLink = sanitizeNotificationLink(
    data.link || "/",
    data.data || {},
  );
  let notificationIcon = data.icon || null;
  let notificationType = data.type || null;
  let browserIds = data.browserIds || [];
  let notificationTitle = data.title || "Connect";

  let newNotification = await prisma.notification.create({
    data: {
      receiverId,
      text: notificationText,
      title: notificationTitle,
      link: notificationLink,
      icon: notificationIcon,
      type: notificationType,
      data: {
        ...(data.data || {}),
        browserIds: browserIds,
      },
    },
  });

  if (newNotification) {
    if (io && typeof io.to === "function") {
      io.to(receiverId).emit("newNotification", newNotification);

      if (browserIds.length > 0) {
        browserIds.forEach((browserId) => {
          io.to(browserRoom(receiverId, browserId)).emit(
            "browserNotification",
            newNotification,
          );
        });
      }
    }

    const dedupeId =
      data.data?.messageId ||
      newNotification?._id ||
      `${notificationType || "n"}-${Date.now()}`;
    const pushBody = data.pushBody || notificationText;
    // The bell feed always gets the notification; the OS push follows the
    // receiver's Notification settings.
    const pushAllowed = await wantsPushForType(receiverId, notificationType);
    if (pushAllowed) sendWebPushToProfile(receiverId, {
      // The push may show another name and picture than the bell feed (secure messages).
      title: data.pushTitle || notificationTitle,
      body: pushBody,
      text: pushBody,
      icon: data.pushIcon || notificationIcon || "/apple-touch-icon.png",
      link: notificationLink,
      type: notificationType,
      tag: data.pushTag || `connect-${String(dedupeId)}`,
      // Per-connection message sound (chat pushes only; see connectSounds).
      ...(data.pushSound ? { sound: data.pushSound } : {}),
      ...(data.pushSilent ? { silent: true } : {}),
      data: data.data || {},
    }).catch((err) => {
      console.warn(
        "[web-push] saveNotification push failed:",
        err?.message || err,
      );
    });
  }
  } catch (err) {
    console.error("saveNotification failed:", err);
    return null;
  }
};

exports.notificationView = async (req, res, next) => {
  try {
    let notificationId = req.body.notificationId;

    if (!isValidId(notificationId)) return next();

    // Only the signed-in user's own notification.
    let updatedNotification = await prisma.notification.updateMany({
      where: { id: String(notificationId), receiverId: String(req.profile._id) },
      data: { isSeen: true },
    });

    if (updatedNotification.count > 0) {
      return res
        .json({ message: "Notification status updated successfully" })
        .status(200);
    }
    return res.json({ message: "Something went wrong" }).status(400);
  } catch (error) {
    return next(error);
  }
};
exports.notificationViewAll = async (req, res, next) => {
  let profile = req.profile;

  let updatedNotification = await prisma.notification.updateMany({
    where: { receiverId: String(profile._id) },
    data: { isSeen: true },
  });

  if (updatedNotification) {
    return res
      .json({ message: "Notification status updated successfully" })
      .status(200);
  }
  res.json({ message: "Something went wrong" }).status(400);
};

exports.getNotifications = async (req, res, next) => {
  // Notification feeds are user-specific and must always be revalidated.
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
  });

  // Only the signed-in user's own notifications; ids in the query are ignored.
  let receverId = req.profile._id;
  // A negative number would load everything.
  let limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 50, 1), 100);
  try {
  // Mongo's $ne also matched documents without a type.
  let notifications = await prisma.notification.findMany({
    where: {
      receiverId: String(receverId),
      OR: [{ type: null }, { type: { not: "message" } }],
    },
    select: NOTIFICATION_SELECT,
    take: limit,
    orderBy: { timestamp: "desc" },
  });
  if (notifications) {
    return res.status(200).json(notifications);
  }
  return res.status(400).json({ message: "Failed to get notificaiton" });
  } catch (error) {
    return next(error);
  }
};

// HTTP-based new notifications polling
exports.getNewNotifications = async (req, res, next) => {
  try {
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    });

    // Only the signed-in user's own notifications; a profileId in the query is ignored.
    const profileId = req.profile._id;

    const notifications = await prisma.notification.findMany({
      where: {
        receiverId: String(profileId),
        isSeen: false,
        OR: [{ type: null }, { type: { not: "message" } }],
      },
      select: NOTIFICATION_SELECT,
      take: 20,
      orderBy: { timestamp: "desc" },
    });

    return res.status(200).json({ notifications });
  } catch (error) {
    console.error("Error fetching new notifications:", error);
    return res.status(500).json({ notifications: [] });
  }
};

exports.deleteNotification = async (req, res, next) => {
  try {
    const notificationId = req.body.notificationId;
    const profileId = req.profile?._id;

    if (!isValidId(notificationId)) {
      return res.status(400).json({ message: "Invalid notification id" });
    }

    const deleted = await prisma.notification.deleteMany({
      where: { id: String(notificationId), receiverId: String(profileId) },
    });

    if (!deleted.count) {
      return res.status(404).json({ message: "Notification not found" });
    }

    return res.status(200).json({ message: "Notification deleted" });
  } catch (error) {
    console.error("Error deleting notification:", error);
    return res.status(500).json({ message: "Failed to delete notification" });
  }
};

// Resolve (delete) any pending Ludo invite notifications for this profile once
// the invite has been accepted or declined - invitation alerts/notifications
// should only ever be visible before the invite is resolved.
exports.resolveLudoInviteNotifications = async (req, res, next) => {
  try {
    const profileId = req.profile?._id;
    const gameId = req.body?.gameId;
    const inviterId = req.body?.inviterId;

    if (!profileId) {
      return res.status(400).json({ message: "Profile required" });
    }
    if (!gameId) {
      return res.status(400).json({ message: "gameId is required" });
    }

    const filter = inviteFilter(profileId, "ludo_invite", gameId, inviterId);
    const deleted = await prisma.notification.deleteMany({ where: filter });
    const result = { deletedCount: deleted.count };

    return res.status(200).json({
      message: "Ludo invite notifications resolved",
      deletedCount: result?.deletedCount || 0,
    });
  } catch (error) {
    console.error("Error resolving ludo invite notifications:", error);
    return res
      .status(500)
      .json({ message: "Failed to resolve ludo invite notifications" });
  }
};

exports.resolveChessInviteNotifications = async (req, res, next) => {
  try {
    const profileId = req.profile?._id;
    const gameId = req.body?.gameId;
    const inviterId = req.body?.inviterId;

    if (!profileId) {
      return res.status(400).json({ message: "Profile required" });
    }
    if (!gameId) {
      return res.status(400).json({ message: "gameId is required" });
    }

    const filter = inviteFilter(profileId, "chess_invite", gameId, inviterId);
    const deleted = await prisma.notification.deleteMany({ where: filter });
    const result = { deletedCount: deleted.count };

    return res.status(200).json({
      message: "Chess invite notifications resolved",
      deletedCount: result?.deletedCount || 0,
    });
  } catch (error) {
    console.error("Error resolving chess invite notifications:", error);
    return res
      .status(500)
      .json({ message: "Failed to resolve chess invite notifications" });
  }
};

exports.resolveCarromInviteNotifications = async (req, res, next) => {
  try {
    const profileId = req.profile?._id;
    const gameId = req.body?.gameId;
    const inviterId = req.body?.inviterId;

    if (!profileId) {
      return res.status(400).json({ message: "Profile required" });
    }
    if (!gameId) {
      return res.status(400).json({ message: "gameId is required" });
    }

    const filter = inviteFilter(profileId, "carrom_invite", gameId, inviterId);
    const deleted = await prisma.notification.deleteMany({ where: filter });
    const result = { deletedCount: deleted.count };

    return res.status(200).json({
      message: "Carrom invite notifications resolved",
      deletedCount: result?.deletedCount || 0,
    });
  } catch (error) {
    console.error("Error resolving carrom invite notifications:", error);
    return res
      .status(500)
      .json({ message: "Failed to resolve carrom invite notifications" });
  }
};

// The same for Chor Police, Call Break and 8 Ball Pool.
const resolveParlorInvite = (type, name) => async (req, res) => {
  try {
    const profileId = req.profile?._id;
    const gameId = req.body?.gameId;
    const inviterId = req.body?.inviterId;

    if (!profileId) {
      return res.status(400).json({ message: "Profile required" });
    }
    if (!gameId) {
      return res.status(400).json({ message: "gameId is required" });
    }

    const filter = inviteFilter(profileId, type, gameId, inviterId);
    const deleted = await prisma.notification.deleteMany({ where: filter });

    return res.status(200).json({
      message: `${name} invite notifications resolved`,
      deletedCount: deleted.count,
    });
  } catch (error) {
    console.error(`Error resolving ${name} invite notifications:`, error);
    return res
      .status(500)
      .json({ message: `Failed to resolve ${name} invite notifications` });
  }
};

exports.resolvePoliceInviteNotifications = resolveParlorInvite("police_invite", "Chor Police");
exports.resolveCallbreakInviteNotifications = resolveParlorInvite("callbreak_invite", "Call Break");
exports.resolvePoolInviteNotifications = resolveParlorInvite("pool_invite", "8 Ball Pool");

exports.deleteAllNotifications = async (req, res, next) => {
  try {
    const profileId = req.profile?._id;
    if (!profileId) {
      return res.status(400).json({ message: "Profile required" });
    }
    let deletedNotification = await prisma.notification.deleteMany({
      where: { receiverId: String(profileId) },
    });
    if (deletedNotification) {
      return res.status(200).json({
        message: "All Notifications Are deleted",
      });
    }
    return res.status(400).json({ message: "Failed to delete notifications" });
  } catch (error) {
    console.error("Error deleting notifications:", error);
    return res.status(500).json({ message: "Failed to delete notifications" });
  }
};

// Read-modify-write of the Profile.deviceTokens Json array.
async function updateDeviceTokens(profileId, change) {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { deviceTokens: true },
  });
  if (!profile) return null;
  const current = jsonArray(profile.deviceTokens);
  const deviceTokens = change(current);
  // Apps re-register their token on every launch. A Profile write drops every
  // cached profile, feed and chat list on this server, so skip no-op writes.
  const unchanged =
    deviceTokens.length === current.length && deviceTokens.every((token, i) => token === current[i]);
  if (!unchanged) {
    await prisma.profile.update({ where: { id: profileId }, data: { deviceTokens } });
  }
  return { deviceTokens };
}

// Register a device token to the authenticated profile
exports.registerDeviceToken = async (req, res, next) => {
  try {
    const token = textOf(req.body?.token);
    if (!token) return res.status(400).json({ message: "Token is required" });
    if (token.length > MAX_TOKEN_LENGTH) return res.status(400).json({ message: "This token is not valid" });

    const profileId = String(req.profile._id);
    const updated = await updateDeviceTokens(profileId, (tokens) => {
      // Usually nothing changes. In a full list the phone in use goes to the
      // end, so that the next new one pushes out one nobody uses.
      if (tokens.includes(token) && tokens.length < MAX_DEVICE_TOKENS) return tokens;
      return [...tokens.filter((other) => other !== token), token].slice(-MAX_DEVICE_TOKENS);
    });

    return res
      .status(200)
      .json({
        message: "Token registered",
        deviceTokens: updated?.deviceTokens || [],
      });
  } catch (err) {
    next(err);
  }
};

// Unregister a device token from the authenticated profile
exports.unregisterDeviceToken = async (req, res, next) => {
  try {
    const token = textOf(req.body?.token);
    if (!token) return res.status(400).json({ message: "Token is required" });

    const profileId = String(req.profile._id);
    const updated = await updateDeviceTokens(profileId, (tokens) =>
      tokens.filter((t) => t !== token),
    );

    return res
      .status(200)
      .json({
        message: "Token unregistered",
        deviceTokens: updated?.deviceTokens || [],
      });
  } catch (err) {
    next(err);
  }
};

// Unregister all device tokens except the current one (if provided)
exports.unregisterAllOtherDeviceTokens = async (req, res, next) => {
  try {
    const profileId = req.profile._id;
    const currentToken = textOf(req.body?.currentToken);

    const row = await prisma.profile.findUnique({
      where: { id: String(profileId) },
      select: { id: true, deviceTokens: true },
    });
    const profile = row && { ...row, deviceTokens: jsonArray(row.deviceTokens) };
    if (!profile) {
      return res.status(404).json({ message: "Profile not found" });
    }

    // If currentToken is provided, keep it; otherwise, remove all tokens
    const previousCount = profile.deviceTokens?.length || 0;
    if (currentToken) {
      // Remove all tokens except the current one, and that same iPhone's
      // address for Apple call pushes (utils/apnsVoip.js), which is stored
      // beside it.
      const { parseVoipDeviceToken } = require("../utils/apnsVoip");
      profile.deviceTokens = profile.deviceTokens.filter(
        (token) =>
          token === currentToken ||
          parseVoipDeviceToken(token)?.paired === currentToken,
      );
    } else {
      // Remove all tokens
      profile.deviceTokens = [];
    }

    const remainingCount = profile.deviceTokens?.length || 0;
    const unregisteredCount = previousCount - remainingCount;

    await prisma.profile.update({
      where: { id: profile.id },
      data: { deviceTokens: profile.deviceTokens },
    });

    return res.status(200).json({
      message: "All other device tokens unregistered",
      deviceTokens: profile.deviceTokens || [],
      remainingCount: remainingCount,
      unregisteredCount: unregisteredCount,
    });
  } catch (err) {
    next(err);
  }
};

// Optional: send a test push to the authenticated user. Always the same words:
// with a push token that leaked, the text of a request would come up on
// somebody else's phone as a notification from Connect, or ring it like a call.
exports.sendTestPush = async (req, res, next) => {
  try {
    const profileId = req.profile._id;
    if (!mayTestPush(String(profileId))) {
      return res.status(429).json({ message: "Too many test notifications. Please try again later." });
    }
    const result = await sendPushToProfile(profileId, {
      title: "Test Notification",
      body: "This is a test",
      data: {},
      force: true,
    });
    return res.status(200).json({ message: "Sent", result });
  } catch (err) {
    next(err);
  }
};

/**
 * Reject an incoming call when the callee presses Decline on the push (app killed — no socket).
 * Same as the socket `video-call-reject` / `audio-call-reject`: the call record is closed (so its
 * ring timer cannot end a later call), the callee's other devices stop ringing and the missed call
 * is logged. A decline for a call that was already answered is ignored.
 */
exports.rejectIncomingCallFromPush = async (req, res, next) => {
  try {
    const io = req.app.get("io");
    const calleeId = String(req.profile._id);
    const callerId = String(req.body?.callerId || "").trim();
    const channelName = String(req.body?.channelName || "").trim();
    const isAudio =
      String(req.body?.isAudio || "false").toLowerCase() === "true";
    if (!callerId || !channelName) {
      return res
        .status(400)
        .json({ message: "callerId and channelName are required" });
    }
    if (io) {
      // Required here: callingSocket loads push helpers this module also uses.
      const { rejectCallFromPush } = require("../sockets/callingSocket");
      // Which phone declined, so that only the others are told to stop ringing.
      const pushToken = typeof req.body?.pushToken === "string" ? req.body.pushToken : undefined;
      await rejectCallFromPush(io, calleeId, { callerId, channelName, pushToken }, isAudio);
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    next(err);
  }
};

/**
 * Where a call stands ('ringing', 'accepted', 'finished', 'unknown'), for a
 * phone that rings because of a push and may have missed the call ending.
 */
exports.incomingCallState = async (req, res, next) => {
  try {
    const channelName = String(req.body?.channelName || "").trim();
    if (!channelName) {
      return res.status(400).json({ message: "channelName is required" });
    }
    // Required here: callingSocket loads push helpers this module also uses.
    const { callState } = require("../sockets/callingSocket");
    return res
      .status(200)
      .json({ state: callState(channelName, String(req.profile._id)) });
  } catch (err) {
    next(err);
  }
};

/**
 * Callee’s device showed the incoming-call push (Notifee). Notify caller’s UI: same as socket `update-call-status` → `updated-call-status`.
 */
exports.notifyIncomingCallRingingFromPush = async (req, res, next) => {
  try {
    const io = req.app.get("io");
    const calleeId = String(req.profile._id);
    const callerId = personId(textOf(req.body?.callerId));
    if (!callerId) {
      return res.status(400).json({ message: "callerId is required" });
    }
    // Only for a call from that person that is really ringing here.
    if (io && await mayReach(calleeId, callerId)) {
      require("../sockets/callingSocket").relayCallStatus(io, calleeId, { to: callerId, status: "Ringing..." });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    next(err);
  }
};
