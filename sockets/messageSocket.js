const validDriveAttachment = require('../utils/personalDriveMessage');
const { prisma, isValidId: isValidObjectId, populated } = require("../utils/db");
const { profileIdOf } = require("./socketAuth");
const checkIsActive = require("../utils/checkIsActive");
const updateLastActive = require("../utils/updateLastActive");
const axios = require("axios");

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
const { findConversationPage, latestMessageIdsByPeer } = require("../utils/conversationPage");
const { createConnectCache, createThrottledWriter } = require("../utils/emotionRelay");
const { createLiveMoods } = require("../utils/liveMoods");

// Message rows with `parent` populated (Mongoose .populate("parent")).
const findMessageWithParent = async (where) =>
  populated(await prisma.message.findFirst({ where, include: { parentDoc: true } }), "parent");
const findMessage = async (id) =>
  (isValidObjectId(id) ? prisma.message.findUnique({ where: { id: String(id) } }) : null);
// Newest-first page of a conversation, read in index order (utils/conversationPage.js).
const findConversationPageWithParent = async (a, b, { skip, take }) =>
  populated(await findConversationPage(a, b, { skip, take, include: { parentDoc: true } }), "parent");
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
    const ids = roomId.split("_");
    return ids.length === 2 && ids.every(isValidObjectId) && ids.includes(me);
  };
  const roomWith = (otherId) => [me, String(otherId)].sort().join("_");
  // The other profile of one of my 1:1 rooms (already checked by isOwnChatRoom).
  const peerOfRoom = (roomId) =>
    isOwnChatRoom(roomId) ? roomId.split("_").find((id) => id !== me) || null : null;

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
    socket.join(roomId);
    const peer = peerOfRoom(roomId);
    if (!peer) return;
    liveMoods.joined(me, peer, socket.id);
    showLiveMoodOf(peer);
  });

  socket.on("leaveRoom", (roomId) => {
    if (typeof roomId !== "string" || roomId === me) return;
    socket.leave(roomId);
    const peer = peerOfRoom(roomId);
    if (peer) liveMoods.left(me, peer, socket.id);
  });

  // The friend whose chat was just opened may be sharing their expression:
  // show it now, not when their face changes next.
  async function showLiveMoodOf(peer) {
    if (!liveMoods.get(peer, me)) return;
    try {
      const connectSet = await emotionConnectCache.get(peer, { mustInclude: [me] });
      const mood = liveMoods.get(peer, me);
      if (mood && connectSet.has(me)) socket.emit("emotion_change", mood);
    } catch (error) {
      console.error("Live expression on open failed:", peer, error?.message || error);
    }
  }

  // Camera off (a call, the setting, a hidden tab) while the chat stays open.
  socket.on("emotion_stop", (payload) => {
    const connectId = payload?.connectId;
    if (me && isValidObjectId(connectId)) liveMoods.stop(me, String(connectId), socket.id);
  });
  socket.on("presence:away", () => liveMoods.away(socket.id));
  socket.on("disconnect", () => liveMoods.disconnected(socket.id));

  socket.on("fetchMessages", async () => {
    let profileContacts = [];
    if (!isValidObjectId(profileId)) return;
    const myProfileRow = await prisma.profile.findUnique({
      where: { id: String(profileId) },
      // Push tokens and browser ids belong to the connect, not to us.
      select: {
        id: true,
        connects: {
          select: {
            connectDoc: {
              omit: { deviceTokens: true, browserIds: true, webPushSubscriptions: true, pendingConnectRelations: true, settings: true },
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
        ? await prisma.message.findMany({ where: { id: { in: latestIds } } })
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
      const ids = [String(user1 || ""), String(user2 || "")];
      if (!ids.includes(me)) return;
      const otherId = ids[0] === me ? ids[1] : ids[0];
      if (!isValidObjectId(otherId)) return;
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

  socket.on("loadMessages", async ({ connectId, skip } = {}) => {
    let limit = 20;
    if (!me || !isValidObjectId(connectId)) return;
    if (skip < 1) {
      return io
        .to(me)
        .emit("loadMessages", { loadedMessages: [], hasNewMessage: false });
    }
    const loadedMessages = await withSecureState(
      await findConversationPageWithParent(me, connectId, { skip: Number(skip) || 0, take: limit }),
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

        // Parse the room to get both user IDs
        const [user1, user2] = room.split("_");

        // Calculate skip based on page
        const skip = (page - 1) * limit;

        // Fetch old messages: between these users, before the given timestamp
        const oldMessages = await withSecureState(
          populated(
            await findConversationPage(user1, user2, {
              before: new Date(beforeTimestamp),
              skip: Math.max(0, Number(skip) || 0),
              take: Math.min(Number(limit) || 20, 100),
              include: { parentDoc: true },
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
        ].filter(Boolean)).emit("deleteMessage", String(messageId));
        // Same cleanup as POST /message/delete.
        await deleteCloudinaryResources([deleted.attachment]);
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
      const reactions = normalizeReactions(message.reacts)
        .filter((reaction) => String(reaction.profile) !== String(profileId));
      if (!remove) reactions.push({ profile: String(profileId), type: reactType || "👍" });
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

  socket.on(
    "speak_message",
    async ({ msgId, connectId, message, attachment, messageType } = {}) => {
      try {
        const targetProfileId = connectId ? String(connectId) : "";
        const senderProfileId = profileId ? String(profileId) : "";
        if (!targetProfileId || !senderProfileId) return;
        if (targetProfileId === senderProfileId) {
          console.warn(
            `Ignoring self-targeted speak_message request from ${senderProfileId}`,
          );
          return;
        }

        const isAudioAttachmentUrl = (url) => {
          if (!url || typeof url !== "string") return false;
          const lower = url.toLowerCase();
          return (
            lower.includes(".mp3") ||
            lower.includes(".wav") ||
            lower.includes(".ogg") ||
            lower.includes(".webm") ||
            lower.includes(".m4a") ||
            lower.includes("/audio/") ||
            lower.includes("voice-")
          );
        };

        // Prefer payload values from client, fallback to DB values by msgId.
        let msgData = null;
        if (msgId) {
          try {
            msgData = await findMessage(msgId);
          } catch (_e) {
            msgData = null;
          }
        }
        // Only a message between the sender and the target can be read out.
        if (msgData) {
          const participants = [String(msgData.senderId), String(msgData.receiverId)];
          if (!participants.includes(senderProfileId) || !participants.includes(targetProfileId)) {
            msgData = null;
          }
        }

        // Secure messages are never read out (the client may still hold the
        // plaintext after opening it).
        if (isSecureMessage(msgData) || messageType === "secure") return;

        const resolvedMessageType =
          messageType ||
          msgData?.messageType ||
          (isAudioAttachmentUrl(attachment || msgData?.attachment)
            ? "audio"
            : "text");

        const resolvedAttachment =
          (typeof attachment === "string" && attachment) ||
          (typeof msgData?.attachment === "string" ? msgData.attachment : "");

        if (resolvedAttachment.startsWith('drive-chat:')) {
          const participants = [String(msgData?.senderId), String(msgData?.receiverId)];
          if (msgData?.attachment !== resolvedAttachment ||
              !participants.includes(senderProfileId) || !participants.includes(targetProfileId)) return;
        }

        const resolvedMessage =
          (typeof message === "string" && message) ||
          (typeof msgData?.message === "string" ? msgData.message : "");

        const isAudioMessage =
          resolvedMessageType === "audio" ||
          isAudioAttachmentUrl(resolvedAttachment);

        if (!isAudioMessage && !resolvedMessage.trim()) return;
        if (isAudioMessage && !resolvedAttachment) return;

        const speakPayload = {
          type: "speak_message",
          messageType: isAudioMessage ? "audio" : "text",
          message: String(resolvedMessage || ""),
          attachment: String(resolvedAttachment || ""),
        };

        // Emit over socket for online clients (web/android).
        io.to(targetProfileId).emit("speak_message", {
          ...speakPayload,
          senderId: senderProfileId,
          targetProfileId,
        });

        // Also send a data-only FCM push.
        try {
          await sendDataPushToProfile(targetProfileId, {
            type: "speak_message",
            messageType: speakPayload.messageType,
            message: speakPayload.message,
            attachment: speakPayload.attachment,
            priority: "high",
            interrupt: true,
          });
        } catch (e) {
          console.error("FCM speak_message send failed:", e?.message || e);
        }
      } catch (e) {
        console.error("Error in speak_message handler:", e?.message || e);
      }
    },
  );

  socket.on("sendMessage", async (payload = {}, ack) => {
    const {
      room,
      senderId: payloadSenderId,
      receiverId,
      message,
      attachment,
      parent,
      isAi = false,
      messageType = "text",
      duration,
      callType,
      callEvent,
      tempId,
    } = payload;
    // The authenticated socket identity is the sender; never trust the payload
    // over it (the payload value is only a fallback for legacy clients).
    const senderId = String(profileId || payloadSenderId || "");
    const secure = isSecureRequest(payload);
    // Web and Expo both derive the room as the sorted pair of profile ids.
    // Recompute it server-side so a client with a stale/malformed room can
    // never send a message the other side doesn't receive.
    const chatRoom =
      senderId && receiverId
        ? [senderId, String(receiverId)].sort().join("_")
        : room;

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
        try {
          const response = await axios.post(
            "https://api.openai.com/v1/chat/completions",
            {
              model: "gpt-3.5-turbo",
              messages: [{ role: "user", content: message }],
            },
            {
              headers: {
                Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
                "Content-Type": "application/json",
              },
            },
          );

          const aiReply = response.data.choices[0].message.content;
          console.log("ai reply", response.data);

          const aiPayload = {
            reply: aiReply,
            senderName: "Chat Gpt",
            senderPP: config?.logo,
            tempId,
          };
          io.to(chatRoom).emit("newMessage", aiPayload);
          reply({ ok: true, ...aiPayload });
          return;
        } catch (error) {
          reply({ ok: false, error: error.message });
          return console.error(error.response?.data || error.message);
        }
      }

      // The block check, duplicate (tempId) lookup and sender profile don't
      // depend on each other: start them together instead of one after
      // another. allSettled keeps each failure reported where it was before.
      const checkBlocks = senderId && receiverId && String(senderId) !== String(receiverId);
      const validTarget = Boolean(senderId) && isValidObjectId(receiverId);
      const [blocksResult, existingResult, senderResult, parentResult] = await Promise.allSettled([
        checkBlocks
          ? prisma.block.findMany({
              where: {
                OR: [
                  { profile: String(senderId), blocked: String(receiverId) },
                  { profile: String(receiverId), blocked: String(senderId) },
                ],
              },
              select: { profile: true },
            })
          : [],
        validTarget && tempId ? findMessageWithParent({ senderId, tempId: String(tempId) }) : null,
        validTarget ? findSenderProfile(senderId) : null,
        validTarget ? findReplyParent(parent, senderId, receiverId) : null,
      ]);

      // Prevent messaging if either user has blocked the other
      try {
        if (checkBlocks) {
          if (blocksResult.status === "rejected") throw blocksResult.reason;
          const blocks = blocksResult.value;
          const senderBlockedReceiver = blocks.some((b) => b.profile === String(senderId));
          const receiverBlockedSender = blocks.some((b) => b.profile === String(receiverId));
          if (senderBlockedReceiver || receiverBlockedSender) {
            const blockedPayload = {
              room: chatRoom,
              senderId,
              receiverId,
              tempId,
              reason: senderBlockedReceiver
                ? "You blocked this user"
                : "You are blocked by this user",
            };
            io.to(String(senderId)).emit("message_blocked", blockedPayload);
            reply({ ok: false, blocked: true, ...blockedPayload });
            return;
          }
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
          message: message == null ? undefined : String(message),
          attachment: attachment || undefined,
          ...(replyTo ? { parent: replyTo } : {}),
          messageType,
          duration: duration == null || Number.isNaN(Number(duration)) ? undefined : Number(duration),
          callType,
          callEvent,
          tempId: tempId == null ? undefined : String(tempId),
          reacts: [],
        },
        // Returned with its reply parent, so it needs no second read.
        include: { parentDoc: true },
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
        reply({ ok: false, error: error?.message || "Failed to send message", tempId });
      }
  });

  // Unified handler to emit emotion change to one, many, or all connects
  // The sender is always this socket's profile (a profileId in the payload is
  // ignored), and only its connects receive it.
  async function handleEmotionChange(payload, ack) {
    const receivedAt = Date.now();
    const {
      emotion,
      connectId,
      connectIds,
      broadcast,
      emotionText,
      emoji,
      confidence,
      quality,
      expression,
      expressionData,
      detectedExpressions,
      emotionScores,
    } = payload || {};
    const targetDescription =
      connectId || connectIds || (broadcast ? "broadcast" : null);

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
      const requested = Array.isArray(connectIds) && connectIds.length > 0
        ? connectIds.map(String)
        : connectId && connectId !== "all"
          ? [String(connectId)]
          : [];
      const connectSet = await emotionConnectCache.get(String(profileId), {
        mustInclude: requested,
      });
      let targets = [];
      if (Array.isArray(connectIds) && connectIds.length > 0) {
        targets = [...new Set(connectIds.map(String))].filter((id) => connectSet.has(id));
      } else if (connectId && connectId !== "all") {
        targets = connectSet.has(String(connectId)) ? [String(connectId)] : [];
      } else {
        // broadcast to all connects
        targets = [...connectSet];
      }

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
        ack({ ok: false, error: error?.message || "Emotion broadcast failed" });
      }
    }
  }

  socket.on("emotion_change", handleEmotionChange);
  // Back-compat alias some clients may send
  socket.on("change_emotion", handleEmotionChange);

  socket.on(
    "typing",
    async ({ room: requestedRoom, isTyping, type, receiverId } = {}) => {
      const room = isValidObjectId(receiverId) ? roomWith(receiverId) : requestedRoom;
      if (!isOwnChatRoom(room)) return;
      // The live-typing preview is plain text; cap it.
      type = typeof type === "string" ? type.slice(0, 500) : type;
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

  socket.on("update_type", (payload) => {
    const { room, type } = payload || {};
    if (!isOwnChatRoom(room)) return;
    io.to(room).emit("update_type", { type });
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
      // Deliver to both participants on every device, once per socket.
      io.to([msg.room, String(msg.senderId), String(msg.receiverId)].filter(Boolean))
        .emit("seenMessage", msg);
      await updateLastActive(profileId);
    } catch (error) {
      console.error("seenMessage failed:", error?.message || error);
    }
  });

  socket.on("last_emotion", async ({ connectId } = {}) => {
    if (!isValidObjectId(connectId) || !me) return;

    let profileData = isValidObjectId(connectId)
      ? await prisma.profile.findUnique({
          where: { id: String(connectId) },
          select: { id: true, _id: true, lastEmotion: true },
        })
      : null;
    if (profileData) {
      io.to(me).emit("last_emotion", profileData);
    }
  });

  // Live voice relays (two-way Agora, auto-connect on the peer). The channel
  // is always the 1:1 chat room of me and `to` (web and Expo both use it), so
  // nobody can start or stop a session in someone else's room.
  socket.on("live-voice-start", async (data) => {
    const { to, channelName } = data || {};
    try {
      if (!to || !channelName) return;
      if (!isValidObjectId(to) || String(channelName) !== roomWith(to)) return;
      let callerName = "Connect";
      try {
        const myProfileData = isValidObjectId(profileId)
          ? await prisma.profile.findUnique({
              where: { id: String(profileId) },
              select: { fullName: true },
            })
          : null;
        callerName = myProfileData?.fullName || "Connect";
      } catch (_e) {}
      const payload = {
        from: String(profileId),
        channelName: String(channelName),
        callerName,
      };
      io.to(String(to)).emit("live-voice-start", payload);
      // Also notify the 1:1 chat room so a peer that is in the conversation
      // still auto-joins if they are not currently addressed by profile id.
      io.to(String(channelName)).emit("live-voice-start", payload);
      // Data-only push too, like speak_message: a phone with the app in the
      // background, locked or closed has no live socket, and its native FCM
      // service starts receiving live voice (the app ignores it on screen).
      sendDataPushToProfile(String(to), {
        type: "live_voice_start",
        from: payload.from,
        channelName: payload.channelName,
        callerName: payload.callerName,
        // Shown as-is by app builds older than LiveVoicePush (instead of a
        // blank "new notification"); the shared id lets the stop replace it.
        title: payload.callerName,
        body: "Started live voice",
        messageId: `live-voice-${payload.channelName}`,
        priority: "high",
      }).catch((e) => console.error("FCM live_voice_start send failed:", e?.message || e));
    } catch (e) {
      console.error("live-voice-start relay failed:", e?.message || e);
    }
  });

  socket.on("live-voice-stop", (data) => {
    const { to, channelName } = data || {};
    try {
      if (!to && !channelName) return;
      if (channelName && !isOwnChatRoom(String(channelName))) return;
      if (to && (!isValidObjectId(to) || (channelName && String(channelName) !== roomWith(to)))) return;
      const payload = {
        from: profileId,
        channelName: channelName || null,
      };
      if (to) {
        io.to(String(to)).emit("live-voice-stop", payload);
      }
      // Also notify anyone in the 1:1 chat room so the peer still
      // disconnects if they are not currently addressed by profile id.
      if (channelName) {
        io.to(String(channelName)).emit("live-voice-stop", payload);
      }
      // Clears a pending background start / "tap to listen" notification.
      const peer = to || peerOfRoom(String(channelName || ""));
      if (peer) {
        sendDataPushToProfile(String(peer), {
          type: "live_voice_stop",
          from: String(profileId),
          channelName: channelName ? String(channelName) : "",
          title: "Live voice",
          body: "Live voice ended",
          messageId: `live-voice-${channelName || roomWith(peer)}`,
          priority: "high",
        }).catch((e) => console.error("FCM live_voice_stop send failed:", e?.message || e));
      }
    } catch (e) {
      console.error("live-voice-stop relay failed:", e?.message || e);
    }
  });
};
