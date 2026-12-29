const validDriveAttachment = require('../utils/personalDriveMessage');
const { prisma, isValidId: isValidObjectId, populated } = require('../utils/db')
const { deleteCloudinaryResources, deleteFilesLater } = require('../utils/cloudinaryCleanup')
const { madeAt } = require('../utils/objectId')
const { notifyNewChatMessage } = require('../utils/chatNotifications')
const { deliverIfReceiverOnline, markDeliveredWithSeen, markAllSeen } = require('../utils/messageStatus')
const { senderDisplayName } = require('../utils/messagePreview')
const { findConversationPage, latestMessageIdsByPeer } = require('../utils/conversationPage')
const { requestContacts } = require('../utils/requestContacts')
const { messagedContacts } = require('../utils/messagedContacts')
const { hideChat, hiddenChatsOf, withoutHidden } = require('../utils/hiddenChats')
const presence = require('../sockets/presence')
const {
    REMINDER_OMIT,
    personId,
    blockReason,
    blockedIds,
    mayReach,
    knowEachOther,
    sendLimitReason,
    readMessage,
    isReaction,
} = require('../utils/chatRules')
const {
    isSecureRequest,
    prepareSecureContent,
    createSecureMessage,
    withSecureState,
    openSecureMessage,
    finishSecureMessage,
    keepSecureMessage,
    unlockSecureMessage,
    deleteSecureContent,
} = require('../utils/secureMessages')
const config = require('../config/config.json')

// The clients let nobody edit a message to more than this.
const MAX_EDITED_TEXT = 10000;
// A client marks the messages of one screen as seen, about a hundred.
const MAX_SEEN_IDS = 500;
const PARENT_SELECT = { id: true, _id: true, message: true, senderId: true, attachment: true, timestamp: true, messageType: true };
const conversationWhere = (a, b) => ({
    OR: [
        { senderId: String(a), receiverId: String(b) },
        { senderId: String(b), receiverId: String(a) },
    ],
});
const findMessage = async (id) =>
    (isValidObjectId(id) ? prisma.message.findUnique({ where: { id: String(id) }, omit: REMINDER_OMIT }) : null);
const WITH_PARENT = { parentDoc: { omit: REMINDER_OMIT } };
const findMessageWithParent = async (where) =>
    populated(await prisma.message.findFirst({ where, omit: REMINDER_OMIT, include: WITH_PARENT }), 'parent');
// Sender profile sent along with a new message to the receiver, who may be a
// stranger: public fields only (same as sockets/messageSocket.js).
const SENDER_PROFILE_SELECT = {
    id: true, fullName: true, displayName: true, username: true, nickname: true, profilePic: true,
    isVerified: true, isOfficial: true, isActive: true, lastActive: true, user: true,
    userDoc: { select: { id: true, firstName: true, surname: true } },
};
const findSenderProfile = async (senderId) =>
    populated(await prisma.profile.findUnique({ where: { id: String(senderId) }, select: SENDER_PROFILE_SELECT }), 'user');
// A reply's parent must belong to the same conversation.
const findReplyParent = async (parent, a, b) =>
    (parent && isValidObjectId(parent)
        ? prisma.message.findFirst({ where: { id: String(parent), ...conversationWhere(a, b) }, select: { id: true } })
        : null);
// relationMode "prisma" refuses to delete a message that is still a reply's
// parent, so replies to the deleted messages lose their link in the same transaction.
const deleteMessagesWhere = async (where, ids) => {
    const unlink = [];
    for (let i = 0; i < ids.length; i += 1000) {
        unlink.push(prisma.message.updateMany({
            where: { parent: { in: ids.slice(i, i + 1000).map(String) } },
            data: { parent: null },
        }));
    }
    const results = await prisma.$transaction([...unlink, prisma.message.deleteMany({ where })]);
    return results[results.length - 1];
};

// The signed-in profile is always one side of a conversation. `profileId`
// query params are ignored: trusting them let any user read anyone's chats.
const viewerId = (req) => String(req.profile?._id || '');
const clampLimit = (value, fallback = 20) => {
    const limit = parseInt(value, 10);
    if (!Number.isFinite(limit) || limit < 1) return fallback;
    return Math.min(limit, 100);
};


const reactionProfileId = (reaction) => String(reaction && reaction.profile ? reaction.profile : reaction || '');
const normalizedReactions = (reactions = []) => {
    const seen = new Set();
    return (Array.isArray(reactions) ? reactions : []).reduce((result, reaction) => {
        const profile = reaction && reaction.profile ? reaction.profile : reaction;
        const id = reactionProfileId(reaction);
        if (!id || seen.has(id)) return result;
        seen.add(id);
        result.push({ profile, type: reaction && reaction.type ? reaction.type : '👍' });
        return result;
    }, []);
};

const canAccessMessage = (message, profileId) =>
    message && [String(message.senderId), String(message.receiverId)].includes(String(profileId));

// Reactions and edits do not cross a block, like messages: true when it was
// answered with a refusal.
const refusedByBlock = async (res, message, profileId) => {
    const me = String(profileId);
    const other = String(message.senderId) === me ? message.receiverId : message.senderId;
    const reason = await blockReason(me, String(other || ''));
    if (reason) res.status(403).json({ message: 'Message blocked', reason });
    return Boolean(reason);
};

const emitReactionUpdate = (io, message) => {
    if (!io || !message) return;
    const payload = { message: message.toObject ? message.toObject() : message, reactions: normalizedReactions(message.reacts) };
    io.to(message.room).emit('messageReactionUpdated', payload);
    io.to(String(message.senderId)).emit('messageReactionUpdated', payload);
    io.to(String(message.receiverId)).emit('messageReactionUpdated', payload);
};

exports.removeMessageReact = async (req, res, next) => {
    try {
        const profileId = req.profile && req.profile._id;
        const { messageId } = req.body;
        const message = await findMessage(messageId);
        if (!message) return res.status(404).json({ message: 'Message not found' });
        if (!canAccessMessage(message, profileId)) return res.status(403).json({ message: 'Message access denied' });
        if (await refusedByBlock(res, message, profileId)) return;
        message.reacts = normalizedReactions(message.reacts).filter((reaction) => String(reaction.profile) !== String(profileId));
        await prisma.message.update({ where: { id: message.id }, data: { reacts: message.reacts } });
        emitReactionUpdate(req.app.get('io'), message);
        return res.status(200).json({ message: 'Message React Removed', updatedMessage: message, reactions: message.reacts });
    } catch (error) { next(error); }
}
exports.addMessageReact = async (req, res, next) => {

    try {
        const profileId = req.profile && req.profile._id;
        const { messageId, reactType = '👍' } = req.body;
        if (!isReaction(reactType)) return res.status(400).json({ message: 'Invalid reaction type' });
        const message = await findMessage(messageId);
        if (!message) return res.status(404).json({ message: 'Message not found' });
        if (!canAccessMessage(message, profileId)) return res.status(403).json({ message: 'Message access denied' });
        if (await refusedByBlock(res, message, profileId)) return;
        message.reacts = normalizedReactions(message.reacts).filter((reaction) => String(reaction.profile) !== String(profileId));
        message.reacts.push({ profile: String(profileId), type: reactType });
        await prisma.message.update({ where: { id: message.id }, data: { reacts: message.reacts } });
        emitReactionUpdate(req.app.get('io'), message);
        return res.status(200).json({ message: 'Message React Added', updatedMessage: message, reactions: message.reacts });

    } catch (error) {
        next(error)
    }

}

// Everything two profiles shared, newest first. Attachments and links are read
// separately so a chat full of photos cannot push its links out of the answer.
// Secure messages are left out: their content must only be seen by opening them.
const SHARED_MEDIA_LIMIT = 200;
const sharedMedia = async (a, b) => {
    const find = (match) => prisma.message.findMany({
        where: { AND: [conversationWhere(a, b), { messageType: { notIn: ['secure', 'call'] } }, match] },
        select: { id: true, _id: true, senderId: true, message: true, attachment: true, messageType: true, timestamp: true },
        orderBy: { timestamp: 'desc' },
        take: SHARED_MEDIA_LIMIT,
    });
    const [attachments, links] = await Promise.all([
        find({ OR: [{ attachment: { startsWith: 'http' } }, { attachment: { startsWith: 'drive-chat:' } }] }),
        find({ OR: [{ message: { contains: 'http://' } }, { message: { contains: 'https://' } }, { message: { contains: 'www.' } }] }),
    ]);
    const byId = new Map([...attachments, ...links].map((row) => [row.id, row]));
    return [...byId.values()].sort((x, y) => y.timestamp - x.timestamp);
};

exports.getMedia = async(req,res,next) => {

    try {
        const fileUrlRegex = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
        if (!isValidObjectId(req.query.profileId)) return res.status(200).json([]);
        // ?all=1 (web Shared Media panel): photos, files, private Drive files and
        // messages with links. Without it the answer stays as older apps expect.
        if (req.query.all === '1') return res.json(await sharedMedia(viewerId(req), req.query.profileId));
        const candidates = await prisma.message.findMany({
            where: { ...conversationWhere(viewerId(req), req.query.profileId), attachment: { startsWith: 'http' } },
            select: { id: true, _id: true, attachment: true, timestamp: true },
            orderBy: { timestamp: 'desc' },
            take: 50,
        });
        let getMessages = candidates.filter((m) => fileUrlRegex.test(m.attachment || '')).slice(0, 10);

        res.json(getMessages).status(200)
        
    } catch (error) {
        next(error)
        
    }
}

exports.getChatList = async(req,res,next) => {
    let timedOut = false;
    const timeout = setTimeout(() => {
        if (!res.headersSent) {
            timedOut = true;
            res.status(408).json({ message: 'Request timeout' });
        }
    }, 8000); // 8 second timeout

    try {
        const profileId = viewerId(req);

        const profileIdStr = String(profileId);
        // `requests=1`: people with a pending connect request are in the list
        // too. Older app versions do not ask, and get connects only.
        const withRequests = String(req.query.requests || '') === '1';
        // Latest message id per peer (one indexed scan per direction) and the
        // profile's connects don't depend on each other: load them together.
        const [sentIds, receivedIds, hiddenChats, myProfileRow] = await Promise.all([
            latestMessageIdsByPeer(profileIdStr, 'sent'),
            latestMessageIdsByPeer(profileIdStr, 'received'),
            // People this profile took out of the list ("Delete chat")
            hiddenChatsOf(profileIdStr),
            prisma.profile.findUnique({
                where: { id: profileIdStr },
                // Slim connect fields (avoid shipping tokens, push subs, nested connects)
                select: {
                    id: true,
                    _id: true,
                    connects: {
                        select: {
                            connectDoc: {
                                select: {
                                    id: true, _id: true, fullName: true, displayName: true, username: true, nickname: true,
                                    profilePic: true, isActive: true, lastActive: true, user: true,
                                    userDoc: { select: { id: true, _id: true, firstName: true, surname: true } },
                                },
                            },
                        },
                    },
                },
            }),
        ]);
        const latestIds = [...new Set([...sentIds, ...receivedIds])];
        const latestMessages = latestIds.length
            ? await withSecureState(await prisma.message.findMany({ where: { id: { in: latestIds } }, omit: REMINDER_OMIT }))
            : [];
        const sentAgg = [];
        const receivedAgg = [];
        latestMessages.forEach((m) => {
            if (m.senderId === profileIdStr) sentAgg.push({ _id: m.receiverId, lastMessage: m });
            if (m.receiverId === profileIdStr) receivedAgg.push({ _id: m.senderId, lastMessage: m });
        });

        if (timedOut || res.headersSent) return;

        const lastMessagesByPeer = new Map();
        const consider = (otherId, msg) => {
            if (otherId == null || !msg) return;
            const key = String(otherId);
            const existing = lastMessagesByPeer.get(key);
            if (!existing || new Date(msg.timestamp) > new Date(existing.timestamp)) {
                lastMessagesByPeer.set(key, msg);
            }
        };
        sentAgg.forEach((row) => consider(row._id, row.lastMessage));
        receivedAgg.forEach((row) => consider(row._id, row.lastMessage));

        const myProfile = myProfileRow && {
            _id: myProfileRow._id,
            connects: myProfileRow.connects
                .map((c) => c.connectDoc)
                .filter(Boolean)
                .map((p) => populated(p, 'user')),
        };

        if (timedOut || res.headersSent) return;
        
        if (!myProfile) {
            clearTimeout(timeout);
            return res.status(400).json({ message: 'Profile Not Found' });
        }

        const requested = withRequests
            ? await requestContacts(profileIdStr, {
                connected: new Set(myProfile.connects.map((connect) => String(connect._id))),
                lastMessages: lastMessagesByPeer,
            })
            : [];
        if (timedOut || res.headersSent) return;

        // Someone I wrote to who is not a connect (and has no pending request)
        // is in the list as well, from the first message on.
        const messaged = await messagedContacts(profileIdStr, {
            peers: sentAgg.map((row) => row._id),
            shown: new Set([
                ...myProfile.connects.map((connect) => String(connect._id)),
                ...requested.map((contact) => String(contact.person._id)),
            ]),
            lastMessages: lastMessagesByPeer,
        });
        if (timedOut || res.headersSent) return;

        if (!withRequests && !messaged.length && (myProfile?.connects == null || myProfile.connects.length === 0)) {
            clearTimeout(timeout);
            return res.status(200).json({ message: 'No Connects Found' });
        }

        // Create a map for quick lookup of last messages
        const messageMap = lastMessagesByPeer;

        // Build profile contacts array
        const profileContacts = myProfile.connects.map(connectProfile => {
            const lastActive = connectProfile.lastActive ? new Date(connectProfile.lastActive) : null;
            const status = presence.statusFromProfile(connectProfile);
            const isOnline = status.isActive;

            return {
                person: { ...connectProfile, isActive: isOnline },
                messages: messageMap.get(connectProfile._id.toString()) ? [messageMap.get(connectProfile._id.toString())] : [],
                isOnline: isOnline,
                lastSeen: lastActive
            };
        });

        // Sort by last message or, without one, by when they asked to connect
        const timeOf = (contact) =>
            new Date(contact.messages?.[0]?.timestamp || contact.request?.at || 0).getTime();
        profileContacts.push(...requested, ...messaged);
        profileContacts.sort((a, b) => timeOf(b) - timeOf(a));

        clearTimeout(timeout);
        // A removed chat stays out until a new message or connect request.
        return res.status(200).json(withoutHidden(profileContacts, hiddenChats));
        
    } catch (error) {
        clearTimeout(timeout);
        console.error('Error in getChatList:', error);
        if (timedOut || res.headersSent) return;
        return next(error);
    }
}
exports.getChatHistory = async(req,res,next) => {
    try {
        const profileId = viewerId(req)
        const connectId = req.query.connectId
        const limit = clampLimit(req.query.limit)
        const skip = Math.max(0, parseInt(req.query.skip, 10) || 0)

        if (!profileId || !isValidObjectId(connectId)) {
            return res.status(400).json({ messages: [], hasMore: false, error: 'connectId is required' });
        }

        // Fetch one extra row instead of a separate count query
        const messages = populated(await findConversationPage(profileId, connectId, {
            omit: REMINDER_OMIT,
            skip,
            take: limit + 1,
            include: { parentDoc: { select: PARENT_SELECT } },
        }), 'parent');

        const hasMore = messages.length > limit;
        const pageMessages = hasMore ? messages.slice(0, limit) : messages;
        await withSecureState(pageMessages);

        // Chat history is private and changes constantly; never let a browser,
        // proxy or service worker reuse an old copy.
        res.set('Cache-Control', 'no-store');
        // Return messages in chronological order (oldest first)
        res.status(200).json({
            messages: pageMessages.reverse(),
            hasMore
        });

    } catch (error) {
        console.error('Error fetching chat history:', error);
        res.status(500).json({ messages: [], hasMore: false, error: 'Could not load messages' });
    }
}

exports.getOldMessages = async(req,res,next) => {
    try {
        const profileId = viewerId(req)
        const connectId = req.query.connectId
        const limit = clampLimit(req.query.limit)
        const beforeTimestamp = req.query.beforeTimestamp

        // Validate required parameters
        if (!isValidObjectId(connectId)) {
            return res.status(400).json({ 
                messages: [], 
                hasMore: false,
                error: 'connectId is required'
            });
        }
        
        if (!beforeTimestamp) {
            return res.status(400).json({ 
                messages: [], 
                hasMore: false,
                error: 'beforeTimestamp is required'
            });
        }
        
        // Validate timestamp
        const timestamp = new Date(beforeTimestamp);
        if (isNaN(timestamp.getTime())) {
            return res.status(400).json({ 
                messages: [], 
                hasMore: false,
                error: 'Invalid timestamp format'
            });
        }
        
        // Messages between these users before the given timestamp
        const messages = populated(await findConversationPage(profileId, connectId, {
            before: timestamp,
            omit: REMINDER_OMIT,
            take: limit + 1,
            include: { parentDoc: { select: PARENT_SELECT } },
        }), 'parent');

        const hasMore = messages.length > limit;
        const resultMessages = messages.slice(0, limit);
        await withSecureState(resultMessages);

        res.set('Cache-Control', 'no-store');
        res.status(200).json({
            messages: resultMessages.reverse(),
            hasMore
        });
        
    } catch (error) {
        console.error('Error fetching old messages:', error);
        res.status(500).json({
            messages: [],
            hasMore: false,
            error: 'Could not load messages'
        });
    }
}




// Generate a unique room ID using user IDs

// HTTP-based message sending
exports.sendMessage = async (req, res, next) => {
    try {
        const io = req.app.get('io');
        const { parent } = req.body;
        const { error: refused, message, attachment, messageType, tempId } = readMessage(req.body);
        const secure = isSecureRequest(req.body);
        // The signed-in profile is the sender; the one in the body is not looked at.
        const senderId = viewerId(req);
        const receiverId = personId(req.body.receiverId);
        if (!senderId || !receiverId) {
            return res.status(400).json({ message: 'senderId and receiverId are required' });
        }
        if (refused) return res.status(400).json({ message: refused });
        let secureContent = null;
        if (secure) {
            const prepared = prepareSecureContent({ message, attachment, messageType });
            if (!prepared.ok) return res.status(400).json({ message: prepared.error });
            secureContent = prepared.content;
        }
        // Same canonical room the socket path and both clients use.
        const room = [senderId, String(receiverId)].sort().join('_');

        // The duplicate check, block check and sender profile don't depend on
        // each other: one round trip instead of three.
        const [existing, reason, known, profileData, replyParent] = await Promise.all([
            tempId ? findMessageWithParent({ senderId, tempId: String(tempId) }) : null,
            blockReason(senderId, receiverId),
            knowEachOther(senderId, receiverId),
            findSenderProfile(senderId),
            findReplyParent(parent, senderId, receiverId),
        ]);
        const replyTo = replyParent?.id || null;

        // Idempotent retries: return the existing copy of this optimistic message.
        if (existing) {
            await withSecureState(existing);
            return res.status(200).json({ message: 'Message sent successfully', data: existing, duplicate: true });
        }

        // Prevent messaging if either user has blocked the other
        if (reason) return res.status(403).json({ message: 'Message blocked', reason });

        if ((secure && typeof attachment === 'string' && attachment.startsWith('drive-chat:')) ||
            !(await validDriveAttachment(attachment, senderId, receiverId))) {
            return res.status(400).json({ message: 'Upload this Drive attachment for the selected standard chat first.' });
        }

        const wait = sendLimitReason(senderId, receiverId, known);
        if (wait) return res.status(429).json({ message: wait });

        const newMessage = secureContent
            ? await createSecureMessage({ room, senderId, receiverId, parent: replyTo, tempId, content: secureContent })
            : await prisma.message.create({
                data: {
                    room,
                    senderId,
                    receiverId: String(receiverId),
                    message,
                    attachment,
                    ...(replyTo ? { parent: replyTo } : {}),
                    messageType,
                    tempId: tempId == null ? undefined : String(tempId),
                    reacts: [],
                },
                // Returned with its reply parent, so it needs no second read.
                omit: REMINDER_OMIT,
                include: WITH_PARENT,
            });

        let updatedMessage = await withSecureState(
            secureContent ? await findMessageWithParent({ id: newMessage.id }) : populated(newMessage, 'parent'),
        );

        if (!profileData) {
            return res.status(404).json({ message: 'Sender profile not found' });
        }
        
        const senderName = senderDisplayName(profileData);
        let senderPP = profileData.profilePic || config.defaultProfile;
        
        // Emit via socket for real-time updates (same events as the socket send path)
        const messagePayload = { updatedMessage, senderName, senderPP, chatPage: true, isRealTime: true, tempId };
        io.to(room).emit('newMessage', messagePayload);
        io.to(senderId).emit('messageSent', messagePayload);

        const connectProfile = profileData;
        io.to(String(receiverId)).emit('newMessageToUser', { updatedMessage, senderName, senderPP, chatPage: false, connectProfile, isRealTime: true });

        // Receiver has the app open right now: delivered (double check).
        deliverIfReceiverOnline(io, updatedMessage).catch((e) =>
            console.error('deliver on send failed:', e?.message || e));

        res.status(200).json({
            message: 'Message sent successfully',
            data: updatedMessage
        });

        // After the response, as on the socket path: the sender never waits
        // for push / web notification delivery or the last-active write.
        updateLastActive(senderId);
        notifyNewChatMessage(io, {
            updatedMessage,
            senderId,
            receiverId,
            senderName,
            senderPP,
            senderProfile: profileData,
            room,
        }).catch((e) => console.error('chat notification failed:', e?.message || e));
        return;

    } catch (error) {
        console.error('Error sending message:', error);
        next(error);
    }
};

// Helper function to update last active time
const updateLastActive = async (userId) => {
    try {
        await prisma.profile.updateMany({ where: { id: String(userId) }, data: { lastActive: new Date() } });
    } catch (error) {
        console.error('Error updating last active time:', error);
    }
};

// HTTP-based new messages polling
exports.getNewMessages = async (req, res, next) => {
    try {
        const { connectId, lastMessageId } = req.query;
        const profileId = viewerId(req);

        if (!profileId) {
            return res.status(400).json({ messages: [] });
        }

        let query;
        
        if (connectId && isValidObjectId(connectId)) {
            // Get messages between two specific users (for Chat.js)
            query = conversationWhere(profileId, connectId);
            
            // If we have a lastMessageId, only get messages newer than that
            if (lastMessageId) {
                const lastMessage = await findMessage(lastMessageId);
                if (canAccessMessage(lastMessage, profileId)) {
                    query.timestamp = { gt: lastMessage.timestamp };
                }
            }
        } else {
            // Get all new messages for the user (for Main.js)
            query = {
                receiverId: String(profileId),
                isSeen: false
            };
            
            // If we have a lastMessageId, only get messages newer than that
            if (lastMessageId) {
                const lastMessage = await findMessage(lastMessageId);
                if (canAccessMessage(lastMessage, profileId)) {
                    query.timestamp = { gt: lastMessage.timestamp };
                }
            }
        }
        
        const newMessages = populated(await prisma.message.findMany({
            where: query,
            omit: REMINDER_OMIT,
            orderBy: { timestamp: 'desc' },
            take: 20,
            include: { parentDoc: { select: PARENT_SELECT } },
        }), 'parent');
        await withSecureState(newMessages);

        const senderIds = [
            ...new Set(
                newMessages
                    .map((msg) => (msg.senderId ? String(msg.senderId) : ''))
                    .filter(Boolean),
            ),
        ];
        const senders =
            senderIds.length > 0
                ? await prisma.profile.findMany({
                      where: { id: { in: senderIds } },
                      select: { id: true, _id: true, fullName: true, profilePic: true },
                  })
                : [];
        const senderMap = new Map(
            senders.map((profile) => [String(profile._id), profile]),
        );

        const enrichedMessages = newMessages.map((msg) => {
            const senderProfile = senderMap.get(String(msg.senderId));
            return {
                ...msg,
                senderName: senderProfile?.fullName || msg.senderName || 'Connect',
                senderPP:
                    senderProfile?.profilePic ||
                    msg.senderPP ||
                    config.defaultProfile,
            };
        });
        
        const validMessages = enrichedMessages.filter(msg => msg.senderId && msg.receiverId);
        
        return res.status(200).json({
            messages: validMessages.reverse()
        });
        
    } catch (error) {
        console.error('Error fetching new messages:', error);
        return res.status(500).json({ messages: [] });
    }
};

// Count unseen new messages for sidebar/update checks
exports.getNewMessagesCount = async (req, res, next) => {
    try {
        const profileId = viewerId(req);

        if (!profileId) {
            return res.status(400).json({ hasNewMessages: false, count: 0 });
        }

        const count = await prisma.message.count({ where: { receiverId: String(profileId), isSeen: false } });
        return res.status(200).json({
            hasNewMessages: count > 0,
            count
        });
    } catch (error) {
        console.error('Error fetching new message count:', error);
        return res.status(500).json({ hasNewMessages: false, count: 0 });
    }
};

// HTTP-based message reactions checking
exports.getMessageReactions = async (req, res, next) => {
    try {
        const { messageId } = req.query;
        
        if (!messageId) {
            return res.status(400).json({ reactions: [] });
        }
        
        const message = await findMessage(messageId);
        
        if (!message) {
            return res.status(404).json({ reactions: [] });
        }
        if (!canAccessMessage(message, req.profile && req.profile._id)) {
            return res.status(403).json({ reactions: [] });
        }
        
        return res.status(200).json({
            reactions: normalizedReactions(message.reacts)
        });
        
    } catch (error) {
        console.error('Error fetching message reactions:', error);
        return res.status(500).json({ reactions: [] });
    }
};

// HTTP-based mark message as seen
exports.markMessageAsSeen = async (req, res, next) => {
    try {
        const { messageId, messageIds } = req.body;
        const ids = messageIds && Array.isArray(messageIds) ? messageIds : (messageId ? [messageId] : []);
        
        if (!ids || ids.length === 0) {
            return res.status(400).json({ message: 'Message ID(s) required' });
        }

        const myId = String(req.profile._id);
        const validIds = ids.slice(0, MAX_SEEN_IDS).filter((id) => typeof id === 'string' && isValidObjectId(id));
        // Only the receiver can mark a message as seen.
        const seenFilter = { id: { in: validIds }, receiverId: myId, isSeen: false };
        const toUpdate = await prisma.message.findMany({
            where: seenFilter,
            select: { id: true, _id: true, room: true, senderId: true, receiverId: true, timestamp: true },
        });
        let result = { modifiedCount: 0, matchedCount: 0 };
        if (toUpdate.length > 0) {
            const { count } = await prisma.message.updateMany({
                where: { id: { in: toUpdate.map((m) => m.id) }, isSeen: false },
                data: { isSeen: true },
            });
            result = { modifiedCount: count, matchedCount: toUpdate.length };
            // Seen implies delivered.
            await markDeliveredWithSeen(toUpdate.map((m) => m.id));
        }

        if (result.modifiedCount > 0) {
            const io = req.app.get('io');
            if (io) {
                // Deliver only to the two participants (all their devices),
                // never broadcast to every connected client; across a block
                // only to my own devices.
                const blocked = await blockedIds(myId);
                toUpdate.forEach((m) => {
                    const rooms = blocked.has(String(m.senderId)) ? [myId] : [m.room, String(m.senderId), myId];
                    io.to(rooms.filter(Boolean)).emit('messageSeen', {
                        messageId: String(m._id),
                        _id: String(m._id),
                        room: m.room,
                        senderId: String(m.senderId),
                        receiverId: String(m.receiverId),
                        messageTimestamp: m.timestamp,
                        seenBy: myId,
                        timestamp: new Date()
                    });
                });
            }
        }

        return res.status(200).json({ 
            message: 'Messages marked as seen',
            updatedCount: result.modifiedCount,
            matchedCount: result.matchedCount
        });
        
    } catch (error) {
        console.error('Error marking message as seen:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
};

// "Mark all as read": every unseen message to me becomes seen, or only the
// ones from `connectId` when it is given. Senders see the eye icon and my
// other devices clear their unread badges (utils/messageStatus.js).
exports.markAllMessagesAsSeen = async (req, res, next) => {
    try {
        const myId = viewerId(req);
        const connectId = req.body?.connectId || null;
        if (!myId) {
            return res.status(401).json({ message: 'Not signed in' });
        }
        if (connectId && !isValidObjectId(connectId)) {
            return res.status(400).json({ message: 'Invalid connectId' });
        }

        const result = await markAllSeen(req.app.get('io'), { receiverId: myId, connectId });
        res.set('Cache-Control', 'no-store');
        return res.status(200).json({
            message: 'Messages marked as read',
            updatedCount: result.count,
            senderIds: result.senderIds,
            seenAt: result.seenAt,
        });
    } catch (error) {
        console.error('Error marking all messages as read:', error);
        return res.status(500).json({ message: 'Could not mark messages as read' });
    }
};

exports.deleteMessage = async (req, res, next) => {
    try {
        const { messageId } = req.body;
        
        if (!messageId) {
            return res.status(400).json({ message: 'Message ID is required' });
        }
        
        const message = await findMessage(messageId);
        
        if (!message) {
            return res.status(404).json({ message: 'Message not found' });
        }
        
        // Message sender IDs are stored as strings, while req.profile._id is an ObjectId.
        // Normalize both sides before checking ownership.
        if (String(message.senderId) !== String(req.profile._id)) {
            return res.status(403).json({ message: 'You can only delete your own messages' });
        }
        
        // Delete the message
        await deleteMessagesWhere({ id: message.id }, [message.id]);
        await deleteCloudinaryResources([message.attachment], { owner: message.senderId, since: madeAt(message) });
        await deleteSecureContent([message.id]);
        
        // Emit real-time event to all users in the chat room
        const io = req.app.get('io');
        if (io) {
            // Room + both participants so the other side's chat list and any
            // device without the chat open also drop the message.
            io.to([message.room, String(message.senderId), String(message.receiverId)].filter(Boolean))
                .emit('deleteMessage', String(message.id));
        }
        
        return res.status(200).json({ message: 'Message deleted successfully' });
    } catch (error) {
        console.error('Error deleting message:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
};

// Same rules as canEditMessage on the clients: my own plain text messages.
exports.editMessage = async (req, res, next) => {
    try {
        const { messageId } = req.body;
        const text = typeof req.body?.message === 'string' ? req.body.message.trim() : '';

        if (!messageId) {
            return res.status(400).json({ message: 'Message ID is required' });
        }
        if (!text) {
            return res.status(400).json({ message: 'Message text is required' });
        }
        if (text.length > MAX_EDITED_TEXT) {
            return res.status(400).json({ message: 'This message is too long.' });
        }

        const message = await findMessage(messageId);
        if (!message) {
            return res.status(404).json({ message: 'Message not found' });
        }
        if (String(message.senderId) !== viewerId(req)) {
            return res.status(403).json({ message: 'You can only edit your own messages' });
        }
        if ((message.messageType || 'text') !== 'text' || !String(message.message || '').trim()) {
            return res.status(400).json({ message: 'Only text messages can be edited' });
        }
        if (await refusedByBlock(res, message, viewerId(req))) return;

        const unchanged = text === String(message.message || '').trim();
        if (!unchanged) {
            await prisma.message.update({
                where: { id: message.id },
                data: { message: text, isEdited: true, editedAt: new Date() },
            });
        }
        const updatedMessage = await findMessageWithParent({ id: message.id });

        const io = req.app.get('io');
        if (io && !unchanged) {
            // Room + both participants: open chats, chat-list previews and
            // every other device of either side.
            io.to([message.room, String(message.senderId), String(message.receiverId)].filter(Boolean))
                .emit('messageEdited', {
                    messageId: String(message.id),
                    _id: String(message.id),
                    room: message.room,
                    senderId: String(message.senderId),
                    receiverId: String(message.receiverId),
                    message: updatedMessage.message,
                    isEdited: Boolean(updatedMessage.isEdited),
                    editedAt: updatedMessage.editedAt,
                });
        }

        return res.status(200).json({ message: 'Message edited successfully', data: updatedMessage });
    } catch (error) {
        console.error('Error editing message:', error);
        next(error);
    }
};

exports.deleteConversation = async (req, res, next) => {
    try {
        const profileId = String(req.profile?._id || '');
        const connectId = personId(req.body?.connectId);
        // `hide: true` ("Delete chat"): the person also leaves my message
        // list until there is a new message. Only my own list changes.
        const hide = req.body?.hide === true || req.body?.hide === 'true';

        if (!profileId || !connectId) {
            return res.status(400).json({ message: 'Profile ID and connect ID are required' });
        }
        if (hide && connectId === profileId) {
            return res.status(400).json({ message: 'Invalid connect ID' });
        }

        const conversationQuery = conversationWhere(profileId, connectId);

        const messages = await prisma.message.findMany({ where: conversationQuery, select: { id: true, attachment: true, messageType: true, senderId: true, timestamp: true } });
        const deleted = await deleteMessagesWhere(conversationQuery, messages.map((message) => message.id));
        const result = { deletedCount: deleted.count };
        deleteFilesLater(messages.map((message) => ({ url: message.attachment, owner: message.senderId, since: madeAt(message) })));
        await deleteSecureContent(messages.filter((message) => message.messageType === 'secure').map((message) => message.id));

        // After the messages are gone, so that nothing is newer than the moment.
        let hidden = false;
        if (hide) {
            try {
                await hideChat(profileId, connectId);
                hidden = true;
            } catch (error) {
                console.warn('Could not remove the chat from the list:', error?.message || error);
            }
        }

        const io = req.app.get('io');
        if (io) {
            io.to(profileId).emit('conversationDeleted', {
                profileId,
                connectId: String(connectId),
                deletedCount: result.deletedCount || 0,
                hidden,
            });
            io.to(String(connectId)).emit('conversationDeleted', {
                profileId: String(connectId),
                connectId: profileId,
                deletedCount: result.deletedCount || 0,
            });
        }

        return res.status(200).json({
            message: 'Conversation deleted successfully',
            deletedCount: result.deletedCount || 0,
            hidden,
        });
    } catch (error) {
        console.error('Error deleting conversation:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
};

exports.sendBump = async (req, res, next) => {
    try {
        const io = req.app.get('io');
        const connectProfile = personId(req.body?.connectProfile);
        // A bump always comes from the signed-in profile.
        const myProfile = req.profile?._id;
        const result = await require('../utils/sendBump').sendBump(io, {
            connectProfile,
            myProfile,
        });
        if (!result.ok) {
            return res.status(400).json({ message: 'Bump failed', reason: result.reason });
        }
        return res.status(200).json({ message: 'Bump sent', skipped: !!result.skipped });
    } catch (error) {
        next(error);
    }
};

// What the receiver does with a vanishing secure message (utils/secureMessages.js).
// Both participants on every device hear of it (not across a block): the
// sender sees what happened, the receiver's other devices follow.
const secureAction = (action, event, details) => async (req, res, next) => {
    try {
        const result = await action({ messageId: req.body?.messageId, profileId: viewerId(req) });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) {
            return res.status(result.status || 400).json({ message: result.error, state: result.state || null });
        }

        const { message } = result;
        const io = req.app.get('io');
        if (io && event) {
            const me = String(message.receiverId);
            const sender = String(message.senderId);
            const reachable = await mayReach(me, sender).catch(() => false);
            io.to(reachable ? [message.room, sender, me].filter(Boolean) : [me])
                .emit(event, {
                    messageId: String(message.id),
                    _id: String(message.id),
                    room: message.room,
                    senderId: sender,
                    receiverId: me,
                    ...details(result),
                });
        }

        const { ok, message: _row, ...rest } = result;
        return res.status(200).json({ messageId: String(message.id), ...(event ? details(result) : {}), ...rest });
    } catch (error) {
        next(error);
    }
};

exports.openSecureMessage = secureAction(openSecureMessage, 'secureMessageOpened', ({ openedAt }) => ({ openedAt }));

// The popup was closed.
exports.finishSecureMessage = secureAction(finishSecureMessage);

// "See again later": older clients show it as opened until they reload.
exports.keepSecureMessage = secureAction(keepSecureMessage, 'secureMessageOpened', ({ secure }) => ({ ...secure }));

// "Unlock": reaches the chats, their caches and the chat list as an edit that
// also changes the kind of message.
exports.unlockSecureMessage = secureAction(unlockSecureMessage, 'messageEdited', ({ message }) => ({
    message: message.message,
    attachment: message.attachment,
    messageType: message.messageType,
    isEdited: false,
    editedAt: null,
}));
