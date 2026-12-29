// server/socketHandler.js
const jwt = require('jsonwebtoken');
const messageSocket = require('./messageSocket');
const { notificationSocket } = require('../controllers/notificationController');
const { prisma, isValidId } = require('../utils/db');
const { isMySQLReady } = require('../config/prisma');
const updateLastActive = require('../utils/updateLastActive');
const callingSocket = require('./callingSocket');
const screenShareSocket = require('./screenShareSocket');
const walkieSocket = require('./walkieSocket');
const shareSocket = require('./shareSocket');
const { sendBump } = require('../utils/sendBump');
const ludoSocket = require('./ludoSocket');
const chessSocket = require('./chessSocket');
const carromSocket = require('./carromSocket');
const policeSocket = require('./policeSocket');
const callbreakSocket = require('./callbreakSocket');
const poolSocket = require('./poolSocket');
const roomSocket = require('./roomSocket');
const presence = require('./presence');
const { browserRoom, createSocketAuth, tokenOf } = require('./socketAuth');
const { guardListeners } = require('./guardListeners');
const { locationAudienceIds } = require('../utils/locationPrivacy');
const { isValidLocation } = require('../services/ai/locationService');
const { canOpen } = require('../services/contentShape');
const { createLimit } = require('../utils/limits');

// A phone that shares its position live sends one every few seconds.
const mayUpdateLocation = createLimit({ windowMs: 10 * 1000, max: 20 });

// The longest time setTimeout can wait, about 25 days.
const MAX_TIMER_MS = 2 ** 31 - 1;

// A socket ends with the sign-in it was opened with. Clients whose transport
// closes connect again by themselves, with the token they have now.
const closeWhenTokenExpires = (socket) => {
    const expiresAt = socket.data?.authenticated && jwt.decode(tokenOf(socket))?.exp;
    if (!expiresAt) return null;
    return setTimeout(() => socket.conn.close(), Math.min(expiresAt * 1000 - Date.now(), MAX_TIMER_MS));
};

// Profile.connects (join table) -> profile ids of the people who get this
// person's live location. Not the official account, everyone's connect.
async function connectIdsOf(profileId) {
    if (!isValidId(profileId)) return [];
    const rows = await prisma.profileConnect.findMany({
        where: { profile: String(profileId), connectDoc: { isOfficial: false } },
        select: { connect: true },
    });
    return rows.map((row) => row.connect);
}

module.exports = function socketHandler(io) {
    // Verify each connection's access token before 'connection' fires; the
    // socket's identity is the token's profile (see socketAuth.js).
    io.use(createSocketAuth().middleware);

    // profileId -> socketId
    const onlineUsers = new Map();
    // profileId -> Set of socketIds (to track multiple connections per user)
    const profileSockets = new Map();

    io.on('connection', async (socket) => {
        // First, so that it covers every listener added below.
        guardListeners(socket);
        // Every feature below listens for 'disconnect' itself: more than Node's
        // usual 10, which it would report as a leak for every connection.
        socket.setMaxListeners(20);
        // Set by the auth middleware: the verified profile (or, in grace
        // mode, the claimed one); null for anonymous sockets.
        const profileId = socket.data?.profileId || null;
        const browserId = socket.handshake.query?.browserId;
        const signInTimer = closeWhenTokenExpires(socket);

        console.info('[realtime_socket_connected]', {
            socketId: socket.id,
            profileId: profileId || null,
            browserId: browserId || null,
            transport: socket.conn?.transport?.name || null,
        });

        if (profileId && profileId !== 'undefined') {
            socket.join(String(profileId));
            console.info('[realtime_socket_room_joined]', {
                socketId: socket.id,
                profileId: String(profileId),
                roomSize: io.sockets.adapter.rooms.get(String(profileId))?.size || 0,
            });
            
            // Track multiple socket connections per profile
            if (!profileSockets.has(profileId)) {
                profileSockets.set(profileId, new Set());
            }
            profileSockets.get(profileId).add(socket.id);
            onlineUsers.set(profileId, socket.id);

            // Join browser-specific room if browserId is provided
            if (typeof browserId === 'string' && browserId && browserId !== 'undefined' && browserId.length <= 100) {
                socket.join(browserRoom(profileId, browserId));
            }

            // Register every event handler synchronously, BEFORE any awaited
            // database work. Clients emit (sendMessage, audio-call, joinRoom,
            // answer-call...) immediately after the connect acknowledgement;
            // handlers registered after an await silently dropped those
            // events, and none were registered at all while MongoDB was
            // still connecting.
            try {
                messageSocket(io, socket, profileId);
                notificationSocket(io, socket, profileId);
                callingSocket(io, socket, profileId, onlineUsers);
                screenShareSocket(io, socket, profileId);
                walkieSocket(io, socket, profileId);
                shareSocket(io, socket, profileId);
                ludoSocket(io, socket, profileId);
                chessSocket(io, socket, profileId);
                carromSocket(io, socket, profileId);
                policeSocket(io, socket, profileId);
                callbreakSocket(io, socket, profileId);
                poolSocket(io, socket, profileId);
                roomSocket(io, socket, profileId);
            } catch (err) {
                console.error('Error initializing message/notification sockets:', err);
            }

            // Realtime presence: per-socket tracking, instant broadcast to
            // connects, initial status snapshot for this client.
            presence.attachSocket(io, socket, profileId);
        }

        // View post tracking. The viewer is always this socket's own
        // profile; a visitorId sent by the client is ignored.
        socket.on('viewPost', async ({ postId } = {}) => {
            const visitorId = profileId;
            if (!visitorId) return;
            try {
                // The author sees who viewed a post: only people who may open it.
                if (isValidId(postId) && await canOpen('post', postId, visitorId)) {
                    await prisma.postViewer.createMany({
                        data: [{ post: String(postId), profile: String(visitorId) }],
                        skipDuplicates: true,
                    });
                }
                // Update last active time for viewing posts
                await updateLastActive(visitorId);
            } catch (err) {
                console.error('Error updating post viewers:', err);
            }
        });

        // bump notification
        socket.on('bump', async ({ connectProfile } = {}) => {
            if (!profileId) return;
            try {
                // Always from this socket's own profile
                await sendBump(io, { connectProfile, myProfile: profileId });
            } catch (err) {
                console.error('bump emit error', err);
            }
        });

        // Check active status
        socket.on('is_active', async ({ profileId: targetProfileId } = {}) => {
            if (!profileId || typeof targetProfileId !== 'string' || !isValidId(targetProfileId)) return;
            try {
                const status = await presence.getStatusFor(profileId, targetProfileId);
                const lastSeen = status.lastSeen ? new Date(status.lastSeen).getTime() : null;
                socket.emit('is_active', status.isActive, lastSeen, targetProfileId);
            } catch (err) {
                console.error('Error checking active status:', err);
                socket.emit('is_active', false, null, targetProfileId);
            }
        });

        // Location update handler
        // Only this socket's own profile can update its location; a
        // profileId sent by the client is ignored.
        socket.on('location_update', async (payload) => {
            const senderProfileId = profileId;
            const { latitude, longitude, accuracy } = payload?.location || {};
            if (!senderProfileId || !isValidLocation(latitude, longitude) || !mayUpdateLocation(senderProfileId)) return;
            const location = {
                latitude,
                longitude,
                timestamp: Date.now(),
                ...(Number.isFinite(accuracy) ? { accuracy } : {}),
            };
            try {
                // Update profile location in database
                const updated = isValidId(senderProfileId)
                    ? await prisma.profile.updateMany({
                        where: { id: String(senderProfileId) },
                        data: { lastLocation: location },
                    })
                    : { count: 0 };

                if (!updated.count) {
                    console.error('Profile not found for location update:', senderProfileId);
                    return;
                }

                // Update last active time for location update
                await updateLastActive(senderProfileId);

                // The live position goes only to the connects who may see it:
                // none when the sender turned "share my location" off, and
                // never across a block (utils/locationPrivacy.js).
                const audience = await locationAudienceIds(
                    senderProfileId,
                    await connectIdsOf(senderProfileId),
                );
                audience.forEach((connectId) => {
                    io.to(connectId).emit('connect_location_update', { profileId: senderProfileId, location });
                });
            } catch (err) {
                console.error('Error handling location_update:', err);
            }
        });

        // Disconnect
        socket.on('disconnect', async () => {
            clearTimeout(signInTimer);
            console.log(`🔌 Socket disconnected: ${socket.id}`, {
                profileId: profileId || null,
                reason: 'client_or_transport_disconnect',
            });

            // Online/offline is handled by presence.attachSocket; only the
            // call routing map is maintained here.
            if (profileId && profileId !== 'undefined') {
                const sockets = profileSockets.get(profileId);
                if (sockets) {
                    sockets.delete(socket.id);
                    if (sockets.size === 0) profileSockets.delete(profileId);
                }
                if (profileSockets.has(profileId)) {
                    const [remainingSocketId] = profileSockets.get(profileId);
                    onlineUsers.set(profileId, remainingSocketId);
                } else {
                    onlineUsers.delete(profileId);
                }
            }
        });
    });
};
