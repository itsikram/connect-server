const validDriveAttachment = require('../utils/personalDriveMessage');
const { prisma, isValidId: isValidObjectId, populated } = require("../utils/db");
const { profileIdOf } = require("./socketAuth");
const checkIsActive = require("../utils/checkIsActive");
const updateLastActive = require("../utils/updateLastActive");
// Who an answer in the old "AI" chat is from
const AI_SENDER_NAMES = { openai: "Chat Gpt", claude: "Claude", gemini: "Gemini", groq: "Groq", grok: "Grok" };

const { sendDataPushToProfile } = require("../utils/pushNotifications");
const { notifyNewChatMessage } = require("../utils/chatNotifications");
const {
  deliverPending,
  deliverIfReceiverOnline,
  markDelivered,
  markDeliveredWithSeen,
} = require("../utils/messageStatus");
const { senderDisplayName } = require("../utils/messagePreview");
const config = require("../config/config.json");
const {
  isSecureRequest,
  isSecureMessage,
  prepareSecureContent,
  createSecureMessage,
  withSecureState,
  deleteSecureContent,
} = require("../utils/secureMessages");
const { deleteCloudinaryResources } = require("../utils/cloudinaryCleanup");
const { parseDriveMediaUrl, resolveMediaBase, mediaUrlFor } = require("../utils/googleDrive");
const { getAccountConfig } = require("../utils/cloudinary");
const { requestOrigin } = require("../utils/requestOrigin");
const { madeAt } = require("../utils/objectId");
const {
  REMINDER_OMIT,
  personId,
  blockReason,
  blockedIds,
  mayReach,
  areConnected,
  knowEachOther,
  sendLimitReason,
  aiLimitReason,
  maySpeak,
  readMessage,
  readLate,
  isReaction,
  readMood,
} = require("../utils/chatRules");
const { findConversationPage, latestMessageIdsByPeer } = require("../utils/conversationPage");
const { createConnectCache, createThrottledWriter } = require("../utils/emotionRelay");
const { createLiveMoods } = require("../utils/liveMoods");

// Message rows with `parent` populated (Mongoose .populate("parent")).
const WITH_PARENT = { parentDoc: { omit: REMINDER_OMIT } };
const findMessageWithParent = async (where) =>
  populated(await prisma.message.findFirst({ where, omit: REMINDER_OMIT, include: WITH_PARENT }), "parent");
const findMessage = async (id) =>
  (isValidObjectId(id) ? prisma.message.findUnique({ where: { id: String(id) }, omit: REMINDER_OMIT }) : null);
// Newest-first page of a conversation, read in index order (utils/conversationPage.js).
const findConversationPageWithParent = async (a, b, { skip, take }) =>
  populated(await findConversationPage(a, b, { skip, take, omit: REMINDER_OMIT, include: WITH_PARENT }), "parent");
// Sender profile sent along with a new message to the receiver, who may be a
// stranger: public fields only (no tokens, location, addresses or account data).
const SENDER_PROFILE_SELECT = {
  id: true,
  fullName: true,
  displayName: true,
  username: true,
  nickname: true,
  profilePic: true,
  isVerified: true,
  isOfficial: true,
  isActive: true,
  lastActive: true,
  user: true,
  userDoc: { select: { id: true, firstName: true, surname: true } },
};
const findSenderProfile = async (senderId) =>
  populated(
    await prisma.profile.findUnique({ where: { id: String(senderId) }, select: SENDER_PROFILE_SELECT }),
    "user",
  );
// A reply's parent must be a message of the same conversation; any other id
// would hand the sender someone else's message.
const findReplyParent = async (parent, a, b) =>
  parent && isValidObjectId(parent)
    ? prisma.message.findFirst({
        where: {
          id: String(parent),
          OR: [
            { senderId: String(a), receiverId: String(b) },
            { senderId: String(b), receiverId: String(a) },
          ],
        },
        select: { id: true },
      })
    : null;

// Nobody shares a mood with more people at once than this, by name.
const MAX_MOOD_TARGETS = 500;
const MAX_SPOKEN_TEXT = 500;
const isAudioAddress = (address) =>
  /\.(mp3|wav|ogg|webm|m4a)|\/audio\/|voice-/i.test(String(address || ""));
/**
 * The address of a voice note as another phone may play it, or "". The stored
 * one came from a client: a path like ours is put on our own address, so that
 * the sound can never come from somebody else's server.
 */
const ownSoundAddress = async (stored, request) => {
  const address = String(stored || "");
  // Checked when it was sent (utils/personalDriveMessage.js).
  if (address.startsWith("drive-chat:")) return address;
  try {
    const { protocol, hostname, pathname } = new URL(address);
    const file = parseDriveMediaUrl(address);
    if (file) {
      const base = await resolveMediaBase().catch(() => requestOrigin(request));
      return base ? mediaUrlFor(base, { ...file, name: decodeURIComponent(pathname.split("/").pop()) }) : "";
    }
    const cloud = getAccountConfig().cloud_name;
    const isOurs = Boolean(cloud) && hostname === "res.cloudinary.com" && pathname.split("/")[1] === cloud;
    return protocol === "https:" && isOurs ? address : "";
  } catch (_e) {
    return "";
  }
};

// emotion_change: connect lists cached across sockets, "last emotion"
// writes coalesced per profile (see utils/emotionRelay.js).
const emotionConnectCache = createConnectCache({
  load: async (senderId) => {
    if (!isValidObjectId(senderId)) return [];
    // The official account is everyone's connect; expressions are for people.
    const rows = await prisma.profileConnect.findMany({
      where: { profile: String(senderId), connectDoc: { isOfficial: false } },
      select: { connect: true },
    });
    return rows.map((row) => row.connect);
  },
});
const emotionProfileWriter = createThrottledWriter({
  write: (senderId, data) => prisma.profile.update({ where: { id: senderId }, data }),
  onError: (senderId, error) =>
    console.error("Failed to persist emotion profile:", senderId, error?.message || error),
});

// The expressions being shared right now (see utils/liveMoods.js). An empty
// emotion tells the friend that sharing ended; the apps already clear on it.
let liveMoodsIo = null;
const liveMoods = createLiveMoods({
  onEnd: (from, to) => {
    liveMoodsIo?.to(to).emit("emotion_change", {
      profileId: from,
      emotion: "",
      emotionText: "",
      emoji: "",
      expression: "none",
      ended: true,
      timestamp: new Date(),
    });
  },
});

module.exports = function messageSocket(io, socket, profileId) {
  liveMoodsIo = io;
  const me = String(profileId || "");
  // Chat rooms are the sorted pair of the two profile ids ("a_b"). A socket
  // may only join or read a room it is part of; anything else let any user
  // listen in on, or load, other people's conversations.
  const isOwnChatRoom = (roomId) => {
    if (typeof roomId !== "string" || !me) return false;
    const ids = roomId.split("_").map(personId);
    return ids.length === 2 && ids.every(Boolean) && ids.includes(me);
  };
  const roomWith = (otherId) => [me, String(otherId)].sort().join("_");
  // The other profile of one of my 1:1 rooms (null for a chat with myself).
  const peerOfRoom = (roomId) =>
    isOwnChatRoom(roomId) ? roomId.split("_").map(personId).find((id) => id !== me) || null : null;

  // Delivery status (utils/messageStatus.js): messages waiting for this
  // profile count as delivered once its app is open - when this socket
  // connects in the foreground and whenever the app returns to it.
  if (me) {
    const startsAway =
      String(socket.handshake?.query?.presence || socket.handshake?.auth?.presence || "") === "away";
    if (!startsAway) deliverPending(io, me);
    socket.on("presence:active", () => {
      deliverPending(io, me);
    });
  }

  // The app confirms messages it received while open ({ messageIds }), or
  // asks for everything pending (no ids) when it opens.
  socket.on("markDelivered", async (payload = {}, ack) => {
    const respond = (data) => {
      if (typeof ack === "function") {
        try {
          ack(data);
        } catch (_e) {
          /* client went away */
        }
      }
    };
    try {
      if (!me) return respond({ ok: false, count: 0 });
      const ids = Array.isArray(payload?.messageIds)
        ? payload.messageIds
        : payload?.messageId
          ? [payload.messageId]
          : null;
      const result = ids
        ? await markDelivered(io, { receiverId: me, messageIds: ids })
        : await deliverPending(io, me);
      respond({ ok: true, count: result.count, messageIds: result.messageIds });
    } catch (error) {
      console.error("markDelivered failed:", error?.message || error);
      respond({ ok: false, count: 0 });
    }
  });

  // Room management for real-time messaging
  socket.on("joinRoom", (roomId) => {
    if (!isOwnChatRoom(roomId)) return;
    const peer = peerOfRoom(roomId);
    socket.join(roomWith(peer || me));
    if (!peer) return;
    liveMoods.joined(me, peer, socket.id);
    showLiveMoodOf(peer);
  });

  socket.on("leaveRoom", (roomId) => {
    if (typeof roomId !== "string" || roomId === me) return;
    const peer = peerOfRoom(roomId);
    socket.leave(peer ? roomWith(peer) : roomId);
    if (peer) liveMoods.left(me, peer, socket.id);
  });

  // The friend whose chat was just opened may be sharing their expression:
  // show it now, not when their face changes next.
  async function showLiveMoodOf(peer) {
    if (!liveMoods.get(peer, me)) return;
    try {
      const [connectSet, reachable] = await Promise.all([
        emotionConnectCache.get(peer, { mustInclude: [me] }),
        mayReach(peer, me),
      ]);
      if (!reachable) return;
      const mood = liveMoods.get(peer, me);
      // `current`: shown because the chat opened, not a change of their face.
      // Without it the apps would play it as one (web/src/utils/moodRainbow.js).
      if (mood && connectSet.has(me)) socket.emit("emotion_change", { ...mood, current: true });
    } catch (error) {
      console.error("Live expression on open failed:", peer, error?.message || error);
    }
  }

  // Camera off (a call, the setting, a hidden tab) while the chat stays open.
  socket.on("emotion_stop", (payload) => {
    const connectId = personId(payload?.connectId);
    if (me && connectId) liveMoods.stop(me, connectId, socket.id);
  });
  socket.on("presence:away", () => liveMoods.away(socket.id));
  socket.on("disconnect", () => liveMoods.disconnected(socket.id));

  socket.on("fetchMessages", async () => {
    let profileContacts = [];
    if (!isValidObjectId(profileId)) return;
    const myProfileRow = await prisma.profile.findUnique({
      where: { id: String(profileId) },
      // The fields of the chat list only (getChatList): not the addresses,
      // moods and everything else on the profile of a connect.
      select: {
        id: true,
        connects: {
          select: {
            connectDoc: {
              select: {
                id: true, _id: true, fullName: true, displayName: true, username: true, nickname: true,
                profilePic: true, isActive: true, lastActive: true, user: true,
              },
            },
          },
        },
      },
    });

    if (!myProfileRow) return;
    const myProfile = {
      connects: myProfileRow.connects.map((c) => c.connectDoc).filter(Boolean),
    };
    if (myProfile?.connects !== null) {
      // Only the most recent message each connect sent to this profile, read
      // in one query (not one per connect), marked as 'fromInitialLoad' so
      // frontend doesn't show notification
      const latestIds = await latestMessageIdsByPeer(String(profileId), "received");
      const latestRows = latestIds.length
        ? await prisma.message.findMany({ where: { id: { in: latestIds } }, omit: REMINDER_OMIT })
        : [];
      const latestBySender = new Map();
      for (const row of latestRows) {
        if (!latestBySender.has(row.senderId)) latestBySender.set(row.senderId, row);
      }
      myProfile.connects.forEach((connectProfile) => {
        const latest = latestBySender.get(connectProfile.id);
        // Add flag to indicate these are from initial load (not real-time)
        const messagesWithFlag = (latest ? [latest] : []).map((msg) => ({
          ...(msg.toObject ? msg.toObject() : msg),
          fromInitialLoad: true,
        }));

        profileContacts.push({
          person: connectProfile,
          messages: messagesWithFlag,
        });
      });
      // Emit as 'initialMessages' to distinguish from real-time 'newMessageToUser'
      // Frontend should NOT show notifications for messages with fromInitialLoad flag
      io.to(profileId).emit("initialMessages", profileContacts);
    }
  });

  socket.on("startChat", async ({ user1, user2 } = {}) => {
    try {
      const ids = [personId(user1), personId(user2)];
      if (!me || !ids.includes(me)) return;
      const otherId = ids[0] === me ? ids[1] : ids[0];
      if (!otherId) return;
      const room = roomWith(otherId); // Ensures consistent room ID
      socket.join(room);

      const messages = await withSecureState(
        await findConversationPageWithParent(me, otherId, { take: 20 }),
      );
      socket.emit("previousMessages", messages.reverse());
      socket.emit("roomJoined", { room });
    } catch (error) {
      console.error("startChat failed:", error?.message || error);
    }
  });

  socket.on("loadMessages", async ({ connectId: requestedId, skip } = {}) => {
    let limit = 20;
    const connectId = personId(requestedId);
    if (!me || !connectId) return;
    if (skip < 1) {
      return io
        .to(me)
        .emit("loadMessages", { loadedMessages: [], hasNewMessage: false });
    }
    const loadedMessages = await withSecureState(
      await findConversationPageWithParent(me, connectId, { skip: Math.trunc(Number(skip)) || 0, take: limit }),
    );
    // (Same skip as above, as before: true whenever this page had rows.)
    let messagesLeft = loadedMessages;
    let hasNewMessage = messagesLeft.length < 1 ? false : true;
    let msgList = loadedMessages.reverse();
    // Note: loadMessages is for pagination, not for initial notifications
    return io
      .to(me)
      .emit("loadMessages", { loadedMessages: msgList, hasNewMessage });
  });

  socket.on(
    "fetchOldMessages",
    async ({ room, userId, page, limit, beforeTimestamp }) => {
      try {
        if (!isOwnChatRoom(room)) {
          socket.emit("oldMessages", []);
          return;
        }

        // The two people of the room
        const user1 = me;
        const user2 = peerOfRoom(room) || me;

        // Calculate skip based on page. A negative limit would load everything.
        const size = Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 100);
        const skip = Math.trunc((page - 1) * size);

        // Fetch old messages: between these users, before the given timestamp
        const oldMessages = await withSecureState(
          populated(
            await findConversationPage(user1, user2, {
              before: new Date(beforeTimestamp),
              skip: Math.max(0, skip || 0),
              take: size,
              omit: REMINDER_OMIT,
              include: WITH_PARENT,
            }),
            "parent",
          ),
        );

        // Emit the old messages (pagination - should NOT trigger notifications)
        // Frontend should not create notifications for old paginated messages
        socket.emit("oldMessages", oldMessages.reverse());
      } catch (error) {
        console.error("Error fetching old messages:", error);
        // Return empty array on error - no notifications should be triggered
        socket.emit("oldMessages", []);
      }
    },
  );

  socket.on("deleteMessage", async (messageId) => {
    try {
      if (!isValidObjectId(messageId)) return;
      // Only the sender may delete their own message.
      const deleted = await prisma.message.findFirst({
        where: { id: String(messageId), senderId: String(profileId) },
      });
      // Replies to it lose their link first: relationMode "prisma" refuses to
      // delete a message that is still a reply's parent.
      const removed = deleted
        ? (
            await prisma.$transaction([
              prisma.message.updateMany({ where: { parent: deleted.id }, data: { parent: null } }),
              prisma.message.deleteMany({ where: { id: deleted.id } }),
            ])
          )[1]
        : { count: 0 };
      if (deleted && removed.count) {
        io.to([
          deleted.room,
          String(deleted.senderId),
          String(deleted.receiverId),
        ].filter(Boolean)).emit("deleteMessage", String(deleted.id));
        // Same cleanup as POST /message/delete.
        await deleteCloudinaryResources([deleted.attachment], { owner: deleted.senderId, since: madeAt(deleted) });
        await deleteSecureContent([deleted.id]);
      }
    } catch (error) {
      console.error("deleteMessage failed:", error?.message || error);
    }
  });

  const reactionProfileId = (reaction) => String(reaction && reaction.profile ? reaction.profile : reaction || "");
  const normalizeReactions = (reactions = []) => {
    const seen = new Set();
    return (Array.isArray(reactions) ? reactions : []).reduce((result, reaction) => {
      const profile = reaction && reaction.profile ? reaction.profile : reaction;
      const id = reactionProfileId(reaction);
      if (!id || seen.has(id)) return result;
      seen.add(id);
      result.push({ profile, type: reaction && reaction.type ? reaction.type : "👍" });
      return result;
    }, []);
  };
  const updateReaction = async (messageId, reactType, remove, ack) => {
    try {
      const message = await findMessage(messageId);
      if (!message || ![String(message.senderId), String(message.receiverId)].includes(String(profileId))) {
        if (typeof ack === "function") ack({ ok: false, error: "Message access denied" });
        return;
      }
      const type = reactType || "👍";
      if (!remove && !isReaction(type)) {
        if (typeof ack === "function") ack({ ok: false, error: "Invalid reaction type" });
        return;
      }
      const peer = String(message.senderId) === me ? message.receiverId : message.senderId;
      const reason = await blockReason(me, String(peer || ""));
      if (reason) {
        if (typeof ack === "function") ack({ ok: false, blocked: true, error: reason, reason });
        return;
      }
      const reactions = normalizeReactions(message.reacts)
        .filter((reaction) => String(reaction.profile) !== String(profileId));
      if (!remove) reactions.push({ profile: String(profileId), type });
      message.reacts = reactions;
      await prisma.message.update({ where: { id: message.id }, data: { reacts: reactions } });
      const payload = { message, reactions };
      io.to(message.room).emit("messageReactionUpdated", payload);
      // Also target both profile rooms so the reaction arrives when the other
      // participant has not joined the chat room yet.
      io.to(String(message.senderId)).emit("messageReactionUpdated", payload);
      io.to(String(message.receiverId)).emit("messageReactionUpdated", payload);
      if (typeof ack === "function") ack({ ok: true, ...payload });
    } catch (error) {
      console.error("Message reaction error:", error);
      if (typeof ack === "function") ack({ ok: false, error: "Unable to update reaction" });
    }
  };
  socket.on("reactMessage", (data, ack) => updateReaction(data?.messageId, data?.reactType, false, ack));
  socket.on("removeReactMessage", (data, ack) => updateReaction(data?.messageId, null, true, ack));

  // Reads a message out, or plays a voice note, on the other person's phone at
  // once. So only between two connects, only what is in their chat already
  // (the text and the address in the event are not used), and not without end.
  socket.on("speak_message", async ({ msgId, connectId } = {}) => {
    try {
      const target = personId(connectId);
      if (!me || !target || target === me) return;

      // A message that was just sent is still known by its temporary id.
      const stored =
        (await findMessage(msgId)) ||
        (typeof msgId === "string" && msgId && msgId.length <= 191
          ? await prisma.message.findFirst({ where: { senderId: me, tempId: msgId } })
          : null);
      const people = [String(stored?.senderId), String(stored?.receiverId)];
      // Secure messages are never read out.
      if (!stored || isSecureMessage(stored) || !people.includes(me) || !people.includes(target)) return;
      const allowed = await Promise.all([areConnected(me, target, { peopleOnly: true }), mayReach(me, target)]);
      if (!allowed.every(Boolean)) return;

      const isAudio = stored.messageType === "audio" || isAudioAddress(stored.attachment);
      const speakPayload = {
        type: "speak_message",
        messageType: isAudio ? "audio" : "text",
        message: String(stored.message || "").slice(0, MAX_SPOKEN_TEXT),
        attachment: isAudio ? await ownSoundAddress(stored.attachment, socket.request) : "",
      };
      if (isAudio ? !speakPayload.attachment : !speakPayload.message.trim()) return;
      if (!maySpeak(me, target)) return;

      // Emit over socket for online clients (web/android).
      io.to(target).emit("speak_message", { ...speakPayload, senderId: me, targetProfileId: target });

      // Also send a data-only FCM push.
      try {
        await sendDataPushToProfile(target, { ...speakPayload, priority: "high", interrupt: true });
      } catch (e) {
        console.error("FCM speak_message send failed:", e?.message || e);
      }
    } catch (e) {
      console.error("Error in speak_message handler:", e?.message || e);
    }
  });

  socket.on("sendMessage", async (payload = {}, ack) => {
    const { parent, isAi = false } = payload || {};
    const { error: refused, message, attachment, messageType, duration, tempId } = readMessage(payload || {});
    // The authenticated socket identity is the sender; the one in the payload
    // is not looked at.
    const senderId = me;
    const receiverId = personId(payload?.receiverId);
    const secure = isSecureRequest(payload);
    const late = secure ? {} : readLate(payload);
    // Web and Expo both derive the room as the sorted pair of profile ids.
    // Recompute it server-side so a client with a stale/malformed room can
    // never send a message the other side doesn't receive.
    const chatRoom = roomWith(receiverId);

    const reply = (data) => {
      if (typeof ack === "function") {
        try {
          ack(data);
        } catch (_e) {
          /* ignore client disconnect during ack */
        }
      }
    };

    const serializeMessage = (doc) => {
      const obj = doc?.toObject ? doc.toObject() : doc;
      if (obj && tempId && !obj.tempId) obj.tempId = tempId;
      return obj;
    };

      if (isAi) {
        const wait = refused || aiLimitReason(senderId);
        if (wait) {
          reply({ ok: false, error: wait, tempId });
          return;
        }
        try {
          const { completeForFeature } = require("../controllers/aiCompleteController");
          const { text: aiReply, provider } = await completeForFeature({
            feature: "chat",
            messages: [{ role: "user", content: String(message || "").slice(0, 8000) }],
          });

          const aiPayload = {
            reply: aiReply,
            senderName: AI_SENDER_NAMES[provider] || "Connect AI",
            senderPP: config?.logo,
            tempId,
          };
          // Only to the one who asked: a room could be somebody else's chat.
          reply({ ok: true, ...aiPayload });
          return;
        } catch (error) {
          reply({ ok: false, error: "The AI could not answer. Please try again later.", tempId });
          return console.error("AI chat failed:", error?.status || "", String(error?.message || error).slice(0, 200));
        }
      }

      // The block check, duplicate (tempId) lookup and sender profile don't
      // depend on each other: start them together instead of one after
      // another. allSettled keeps each failure reported where it was before.
      const validTarget = Boolean(senderId && receiverId);
      const [blocksResult, knownResult, existingResult, senderResult, parentResult] = await Promise.allSettled([
        validTarget ? blockReason(senderId, receiverId) : "",
        validTarget ? knowEachOther(senderId, receiverId) : false,
        validTarget && tempId ? findMessageWithParent({ senderId, tempId: String(tempId) }) : null,
        validTarget ? findSenderProfile(senderId) : null,
        validTarget ? findReplyParent(parent, senderId, receiverId) : null,
      ]);

      // Prevent messaging if either user has blocked the other
      try {
        if (blocksResult.status === "rejected") throw blocksResult.reason;
        const reason = blocksResult.value;
        if (reason) {
          const blockedPayload = { room: chatRoom, senderId, receiverId, tempId, reason };
          io.to(String(senderId)).emit("message_blocked", blockedPayload);
          reply({ ok: false, blocked: true, ...blockedPayload });
          return;
        }
      } catch (e) {
        console.error("block check failed", e?.message || e);
        reply({ ok: false, error: "Could not verify block status" });
        return;
      }

      if (!validTarget) {
        reply({ ok: false, error: "senderId and receiverId are required", tempId });
        return;
      }
      if (refused) {
        reply({ ok: false, error: refused, tempId });
        return;
      }

      let secureContent = null;
      if (secure) {
        const prepared = prepareSecureContent({ message, attachment, messageType });
        if (!prepared.ok) {
          reply({ ok: false, error: prepared.error, tempId });
          return;
        }
        secureContent = prepared.content;
      }

      try {
      // Idempotency: a retry / reconnect flush of the same optimistic message
      // (same tempId) must not create a second copy.
      if (tempId) {
        if (existingResult.status === "rejected") throw existingResult.reason;
        const existing = existingResult.value;
        if (existing) {
          const existingMessage = serializeMessage(await withSecureState(existing));
          reply({ ok: true, updatedMessage: existingMessage, tempId, duplicate: true });
          io.to(String(senderId)).emit("messageSent", {
            updatedMessage: existingMessage,
            chatPage: true,
            isRealTime: true,
            tempId,
          });
          return;
        }
      }

      if (parentResult.status === "rejected") throw parentResult.reason;
      // Clients send `parent: false` when not replying.
      const replyTo = parentResult.value?.id || null;

      if ((secure && typeof attachment === 'string' && attachment.startsWith('drive-chat:')) ||
          !(await validDriveAttachment(attachment, senderId, receiverId))) {
        reply({ ok: false, error: 'Upload this Drive attachment for the selected standard chat first.' });
        return;
      }

      if (knownResult.status === "rejected") throw knownResult.reason;
      const wait = sendLimitReason(senderId, receiverId, knownResult.value);
      if (wait) {
        reply({ ok: false, error: wait, tempId });
        return;
      }

      const newMessage = secureContent
        ? await createSecureMessage({
            room: chatRoom,
            senderId,
            receiverId,
            parent: replyTo,
            tempId,
            content: secureContent,
          })
        : await prisma.message.create({
        data: {
          room: chatRoom,
          senderId,
          receiverId: String(receiverId),
          message,
          attachment,
          ...(replyTo ? { parent: replyTo } : {}),
          messageType,
          duration,
          tempId: tempId == null ? undefined : String(tempId),
          reacts: [],
          ...(late.timestamp ? { timestamp: late.timestamp } : {}),
          // They have it already: no reminder mail either.
          ...(late.received ? { unseenReminderEmailSentAt: new Date() } : {}),
        },
        // Returned with its reply parent, so it needs no second read.
        omit: REMINDER_OMIT,
        include: WITH_PARENT,
      });

      let updatedMessage = await withSecureState(
        secureContent
          ? await findMessageWithParent({ id: newMessage.id })
          : populated(newMessage, "parent"),
      );
      if (senderResult.status === "rejected") throw senderResult.reason;
      const profileData = senderResult.value;
      if (!profileData) {
        reply({ ok: false, error: "Sender profile not found" });
        return;
      }
      const senderName = senderDisplayName(profileData);
      let senderPP = profileData.profilePic || config?.defaultProfile;

      updatedMessage = serializeMessage(updatedMessage);
      updatedMessage.senderName = senderName;
      updatedMessage.senderPP = senderPP;

      const messagePayload = {
        updatedMessage,
        senderName,
        senderPP,
        chatPage: true,
        isRealTime: true,
        tempId,
      };

      io.to(chatRoom).emit("newMessage", messagePayload);
      // Sender confirmation on every device of the sender (web tab + phone),
      // even if they are not currently in the chat room.
      io.to(String(senderId)).emit("messageSent", messagePayload);
      reply({ ok: true, updatedMessage, tempId });

      // Last-active bookkeeping never delays delivery (and is throttled).
      updateLastActive(senderId);

      const connectProfile = profileData;
      // Emit newMessageToUser only for real-time messages (isRealTime: true)
      // This ensures the receiver gets notification only when a NEW message arrives
      io.to(String(receiverId)).emit("newMessageToUser", {
        updatedMessage,
        senderName,
        senderPP,
        chatPage: false,
        connectProfile,
        isRealTime: true, // Flag indicates this is a real-time notification, not from initial load
      });

      // Receiver has the app open right now: delivered (double check).
      deliverIfReceiverOnline(io, updatedMessage).catch((e) =>
        console.error("deliver on send failed:", e?.message || e),
      );

      // Their phone got it over the local network and told them then.
      if (late.received) return;

      // Push (mobile) + bell / Web Push (web). Runs after the ack so sending
      // never waits on notification delivery.
      await notifyNewChatMessage(io, {
        updatedMessage,
        senderId,
        receiverId,
        senderName,
        senderPP,
        senderProfile: profileData,
        room: chatRoom,
      });

      } catch (error) {
        console.error("sendMessage failed:", error?.message || error);
        reply({ ok: false, error: "Failed to send message", tempId });
      }
  });

  // Unified handler to emit emotion change to one, many, or all connects
  // The sender is always this socket's profile (a profileId in the payload is
  // ignored), and only its connects receive it.
  async function handleEmotionChange(payload, ack) {
    const receivedAt = Date.now();
    // Passed on to friends and saved: short texts and plain numbers only.
    const {
      emotion,
      emotionText,
      emoji,
      confidence,
      quality,
      expression,
      expressionData,
      detectedExpressions,
      emotionScores,
    } = readMood(payload);
    const { connectId, connectIds, broadcast } = payload || {};
    const requested = Array.isArray(connectIds) && connectIds.length > 0
      ? [...new Set(connectIds.slice(0, MAX_MOOD_TARGETS).map(personId))]
      : connectId && connectId !== "all"
        ? [personId(connectId)]
        : [];
    const targetDescription =
      requested.length ? requested.slice(0, 5) : (broadcast || connectId ? "broadcast" : null);

    console.info("[realtime_detection_received]", {
      socketId: socket.id,
      senderProfileId: profileId,
      emotion,
      emotionText,
      expression,
      confidence,
      quality,
      targets: targetDescription,
      receivedAt: new Date(receivedAt).toISOString(),
    });

    try {
      if (!profileId || !emotion) {
        const error = "Missing required parameters for emotion_change";
        console.error(error, {
          profileId,
          emotion,
        });
        if (typeof ack === "function") ack({ ok: false, error });
        return;
      }

      // Resolve target recipients (always among this profile's connects).
      // The list is cached briefly: expressions change several times a
      // second and must not wait on the database each time.
      // A blocked connect is still in that list, so the blocks are asked too.
      const [connectSet, blocked] = await Promise.all([
        emotionConnectCache.get(String(profileId), { mustInclude: requested }),
        blockedIds(me),
      ]);
      // Without anyone named: broadcast to all connects.
      const targets = (requested.length ? requested : [...connectSet])
        .filter((id) => connectSet.has(id) && !blocked.has(id));

      if (!targets || targets.length === 0) {
        console.warn("[realtime_detection_no_targets]", {
          senderProfileId: String(profileId),
          emotion,
          processingMs: Date.now() - receivedAt,
        });
        if (typeof ack === "function") {
          ack({ ok: false, error: "No target connects resolved", recipients: 0 });
        }
        return;
      }

      // Build and broadcast from the socket payload first. Profile persistence
      // is intentionally completed after delivery so MongoDB latency cannot
      // delay the realtime receiver.
      const data = {
        profileId: String(profileId),
        emotion,
        emotionText: emotionText || emotion,
        emoji,
        confidence,
        quality,
        // Include expression data from payload (forward to clients)
        expression: expression || "none",
        expressionData: expressionData || {},
        detectedExpressions: detectedExpressions || [],
        emotionScores: emotionScores || {},
        timestamp: new Date(),
      };

      // Emit to each target room (connect profileId is used as room)
      const recipients = targets.map((toId) => {
        const room = io.sockets.adapter.rooms.get(toId);
        const roomSockets = room ? [...room] : [];
        const fallbackSockets = [...io.sockets.sockets.values()]
          .filter((candidate) => {
            const candidateProfile = profileIdOf(candidate);
            return String(candidateProfile || '') === String(toId);
          })
          .map((candidate) => candidate.id);
        const socketIds = [...new Set([...roomSockets, ...fallbackSockets])];
        return {
          profileId: toId,
          connectedSockets: socketIds.length,
          socketIds,
        };
      });

      // Remembered for a friend who opens this chat a moment later. Only for
      // an open chat with one friend: a broadcast has no chat to leave.
      if (requested.length) {
        targets.forEach((toId) => {
          liveMoods.set(me, toId, socket.id, data);
          // The last one of a chat that was just closed must not stay.
          if (!socket.rooms.has(roomWith(toId))) liveMoods.left(me, toId, socket.id);
        });
      }

      targets.forEach((toId) => {
        try {
          const recipient = recipients.find(
            ({ profileId }) => String(profileId) === String(toId),
          );
          if (recipient?.socketIds?.length) {
            recipient.socketIds.forEach((socketId) => {
              io.to(socketId).emit("emotion_change", data);
            });
          } else {
            io.to(toId).emit("emotion_change", data);
          }
        } catch (e) {
          console.error(
            "Emit emotion_change failed for",
            toId,
            e?.message || e,
          );
        }
      });

      console.info("[realtime_detection_broadcast]", {
        senderProfileId: String(profileId),
        emotion: data.emotion,
        expression: data.expression,
        confidence: data.confidence,
        recipients,
        processingMs: Date.now() - receivedAt,
      });

      if (typeof ack === "function") {
        ack({
          ok: true,
          recipients: recipients.length,
          connectedRecipients: recipients.filter(
            ({ connectedSockets }) => connectedSockets > 0,
          ).length,
        });
      }

      // "Last emotion" (shown when a friend opens the chat later) is saved
      // after delivery and at most every few seconds, with the latest value.
      if (isValidObjectId(profileId)) {
        const toNumber = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));
        emotionProfileWriter.schedule(String(profileId), {
          lastEmotion: String(emotion),
          lastEmotionText: String(emotionText || emotion),
          lastEmotionEmoji: emoji == null ? null : String(emoji),
          lastEmotionConfidence: toNumber(confidence),
          lastEmotionQuality: toNumber(quality),
        });
      }
    } catch (error) {
      console.error("Error in emotion_change handler:", error);
      if (typeof ack === "function") {
        ack({ ok: false, error: "Emotion broadcast failed" });
      }
    }
  }

  socket.on("emotion_change", handleEmotionChange);
  // Back-compat alias some clients may send
  socket.on("change_emotion", handleEmotionChange);

  socket.on(
    "typing",
    async ({ room: requestedRoom, isTyping, type, receiverId: requestedId } = {}) => {
      const receiverId = personId(requestedId) || peerOfRoom(requestedRoom);
      if (!me || !receiverId || !(await mayReach(me, receiverId))) return;
      const room = roomWith(receiverId);
      // The live-typing preview is plain text; cap it.
      type = typeof type === "string" ? type.slice(0, 500) : undefined;
      if (isTyping) {
        socket.to(room).emit("typing", {
          receiverId,
          senderId: me,
          isTyping: true,
          type,
        });
        // Update last active time for typing activity (only when actively typing)
        await updateLastActive(me);
      } else {
        socket.to(room).emit("typing", {
          receiverId,
          senderId: me,
          isTyping: false,
        });
      }
      // socket.to(room).emit('typing');
    },
  );

  socket.on("update_type", async (payload) => {
    const { room, type } = payload || {};
    const peer = peerOfRoom(room);
    if (!peer || typeof type !== "string" || !(await mayReach(me, peer))) return;
    io.to(roomWith(peer)).emit("update_type", { type: type.slice(0, 500) });
  });

  socket.on("seenMessage", async (message) => {
    try {
      const messageId = message?._id;
      if (!messageId || !isValidObjectId(messageId)) return;
      // Only the receiver can mark a message as seen.
      const { count } = await prisma.message.updateMany({
        where: { id: String(messageId), receiverId: String(profileId) },
        data: { isSeen: true },
      });
      if (!count) return;
      // Seen implies delivered.
      await markDeliveredWithSeen([messageId]);
      const msg = await findMessage(messageId);
      if (!msg) return;
      // Deliver to both participants on every device, once per socket; across a
      // block only to my own.
      const sender = String(msg.senderId);
      io.to((await mayReach(me, sender)) ? [msg.room, sender, me].filter(Boolean) : [me])
        .emit("seenMessage", msg);
      await updateLastActive(profileId);
    } catch (error) {
      console.error("seenMessage failed:", error?.message || error);
    }
  });

  // Moods are for connects, the last one as well as the live one, and only
  // while the person has "Share emotion" on.
  socket.on("last_emotion", async ({ connectId: requestedId } = {}) => {
    const connectId = personId(requestedId);
    if (!me || !connectId) return;
    const [connectSet, reachable, setting] = await Promise.all([
      emotionConnectCache.get(connectId, { mustInclude: [me] }),
      mayReach(me, connectId),
      prisma.setting.findFirst({ where: { profile: connectId }, select: { isShareEmotion: true } }),
    ]);
    if (!reachable || !connectSet.has(me) || !setting?.isShareEmotion) return;

    const profileData = await prisma.profile.findUnique({
      where: { id: connectId },
      select: { id: true, _id: true, lastEmotion: true },
    });
    if (profileData) {
      io.to(me).emit("last_emotion", profileData);
    }
  });

  // Live voice was removed. An app or page that has not updated yet can still
  // start it: tell that device it has ended, so it does not sit alone in a
  // voice channel with its microphone open. Nothing goes to the friend.
  socket.on("live-voice-start", (data) => {
    const { to, channelName } = data || {};
    if (!isValidObjectId(to) || typeof channelName !== "string") return;
    socket.emit("live-voice-stop", { from: String(to), channelName });
  });
};
