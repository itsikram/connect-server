const { prisma } = require('../utils/db');
const { peerServersConfigured } = require('../utils/peerSocketAdapter');

// "Request screen share": one person asks the other to share their screen
// (from a call or from the chat). The other person sees a popup with Accept /
// Decline; Accept starts their screen share into the call with the requester.
// This module only relays the request and its answer. The share itself goes
// over the call's Agora channel (a second Agora user, see the clients'
// screen-share uid).
//
// Client -> server
//   screen-share-request         { to, channelName? }
//   screen-share-request-cancel  { to, requestId }
//   screen-share-response        { to, requestId, accepted, reason? }
//   screen-share-state           { to, channelName, sharing }
// Server -> client
//   screen-share-request           { requestId, from, fromName, fromProfilePic, channelName, expiresAt }
//   screen-share-request-status    { to, requestId, status: 'sent' | 'pending' | 'offline' | 'invalid' }
//   screen-share-request-response  { requestId, from, status: 'accepted' | 'declined' | 'timeout', reason? }
//   screen-share-request-cancelled { requestId, from, reason: 'cancelled' | 'timeout' | 'answered_elsewhere' | 'requester_left' }
//   screen-share-state             { from, channelName, sharing }

const REQUEST_TIMEOUT_MS = Number(process.env.SCREEN_SHARE_REQUEST_TIMEOUT_MS) || 30000;
const REQUESTER_GONE_GRACE_MS = Number(process.env.SCREEN_SHARE_REQUESTER_GRACE_MS) || 5000;
const MAX_ID_LENGTH = 64;

// `${from}->${to}` -> { requestId, from, to, channelName, timer, createdAt }
// Shared by every socket: the requester and the person asked are on
// different sockets (often different platforms).
const pendingRequests = new Map();

const keyOf = (from, to) => `${from}->${to}`;
const validId = (value) => typeof value === 'string' || typeof value === 'number'
    ? String(value).length > 0 && String(value).length <= MAX_ID_LENGTH
    : false;
const roomHasSockets = (io, room) => (io.sockets.adapter.rooms.get(String(room))?.size || 0) > 0;
const newRequestId = () => `ssr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const clearRequest = (key) => {
    const pending = pendingRequests.get(key);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingRequests.delete(key);
    return pending || null;
};

const findRequester = async (id) => {
    try {
        return await prisma.profile.findUnique({
            where: { id: String(id) },
            select: { id: true, fullName: true, profilePic: true },
        });
    } catch (_) {
        return null;
    }
};

module.exports = function screenShareSocket(io, socket, profileId) {
    const me = String(profileId);

    socket.on('screen-share-request', async ({ to, channelName } = {}) => {
        if (!validId(to) || String(to) === me) {
            socket.emit('screen-share-request-status', { to: to ? String(to) : '', requestId: null, status: 'invalid' });
            return;
        }
        const target = String(to);
        const key = keyOf(me, target);
        const existing = pendingRequests.get(key);
        // One request at a time per pair: a second tap (or another of my
        // devices) while the first is unanswered is ignored.
        if (existing) {
            socket.emit('screen-share-request-status', { to: target, requestId: existing.requestId, status: 'pending' });
            return;
        }
        // Nobody to ask (no connected device). With peer servers the other
        // person may be connected elsewhere, so always try there.
        if (!peerServersConfigured() && !roomHasSockets(io, target)) {
            socket.emit('screen-share-request-status', { to: target, requestId: null, status: 'offline' });
            return;
        }
        const requestId = newRequestId();
        const channel = validId(channelName) ? String(channelName) : '';
        const request = { requestId, from: me, to: target, channelName: channel, timer: null, createdAt: Date.now() };
        // Registered before the await so a duplicate arriving meanwhile is
        // recognised as pending.
        pendingRequests.set(key, request);
        request.timer = setTimeout(() => {
            if (pendingRequests.get(key) !== request) return;
            clearRequest(key);
            io.to(me).emit('screen-share-request-response', { requestId, from: target, status: 'timeout' });
            io.to(target).emit('screen-share-request-cancelled', { requestId, from: me, reason: 'timeout' });
        }, REQUEST_TIMEOUT_MS);

        const requester = await findRequester(me);
        if (pendingRequests.get(key) !== request) return; // cancelled meanwhile
        io.to(target).emit('screen-share-request', {
            requestId,
            from: me,
            fromName: requester?.fullName || 'Someone',
            fromProfilePic: requester?.profilePic || '',
            channelName: channel,
            expiresAt: request.createdAt + REQUEST_TIMEOUT_MS,
        });
        // Every device of mine learns the request is out (and its id, to cancel it).
        io.to(me).emit('screen-share-request-status', { to: target, requestId, status: 'sent' });
    });

    socket.on('screen-share-request-cancel', ({ to, requestId } = {}) => {
        if (!validId(to)) return;
        const target = String(to);
        const key = keyOf(me, target);
        const pending = pendingRequests.get(key);
        if (pending && requestId && pending.requestId !== String(requestId)) return;
        clearRequest(key);
        io.to(target).emit('screen-share-request-cancelled', {
            requestId: pending?.requestId || (requestId ? String(requestId) : null),
            from: me,
            reason: 'cancelled',
        });
    });

    // The person asked answers. `to` is the requester.
    socket.on('screen-share-response', ({ to, requestId, accepted, reason } = {}) => {
        if (!validId(to) || !requestId) return;
        const requester = String(to);
        const key = keyOf(requester, me);
        const pending = pendingRequests.get(key);
        // A late answer for a request that timed out or was cancelled (the
        // requester was already told), or someone else's request id.
        if (pending && pending.requestId !== String(requestId)) return;
        if (!pending && !peerServersConfigured()) return;
        clearRequest(key);
        io.to(requester).emit('screen-share-request-response', {
            requestId: String(requestId),
            from: me,
            status: accepted ? 'accepted' : 'declined',
            ...(typeof reason === 'string' && reason.length <= 64 ? { reason } : {}),
        });
        // Close the popup on my other devices.
        socket.to(me).emit('screen-share-request-cancelled', {
            requestId: String(requestId), from: requester, reason: 'answered_elsewhere',
        });
    });

    // "X is sharing their screen" for the other side's call screen. The
    // picture itself comes over Agora; this only labels it sooner.
    socket.on('screen-share-state', ({ to, channelName, sharing } = {}) => {
        if (!validId(to) || String(to) === me) return;
        io.to(String(to)).emit('screen-share-state', {
            from: me,
            channelName: validId(channelName) ? String(channelName) : '',
            sharing: !!sharing,
        });
    });

    // The requester closed the app or tab: withdraw their open requests once
    // none of their devices is left.
    socket.on('disconnect', () => {
        const mine = [...pendingRequests.values()].filter((r) => r.from === me);
        if (!mine.length) return;
        setTimeout(() => {
            if (roomHasSockets(io, me)) return;
            for (const request of mine) {
                const key = keyOf(request.from, request.to);
                if (pendingRequests.get(key) !== request) continue;
                clearRequest(key);
                io.to(request.to).emit('screen-share-request-cancelled', {
                    requestId: request.requestId, from: me, reason: 'requester_left',
                });
            }
        }, REQUESTER_GONE_GRACE_MS);
    });
};

// Exposed for tests.
module.exports.pendingRequests = pendingRequests;
