const { prisma, isValidId } = require('../utils/db');
const { peerServersConfigured } = require('../utils/peerSocketAdapter');
const { isBlockedBetween } = require('../utils/blocks');
const { createLimit } = require('../utils/limits');
const { areInCall } = require('./callingSocket');
const { isChannelOf } = require('./callChannel');

// "Request screen share": one person asks the other to share their screen
// (from a call or from the chat). The other person sees a popup with Accept /
// Decline; Accept starts their screen share into the call with the requester.
// Only connects, and the two people of a running call, can be asked.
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
//   screen-share-request-status    { to, requestId, status: 'sent' | 'pending' | 'offline' | 'invalid', message? }
//   screen-share-request-response  { requestId, from, status: 'accepted' | 'declined' | 'timeout', reason? }
//   screen-share-request-cancelled { requestId, from, reason: 'cancelled' | 'timeout' | 'answered_elsewhere' | 'requester_left' }
//   screen-share-state             { from, channelName, sharing }

const REQUEST_TIMEOUT_MS = Number(process.env.SCREEN_SHARE_REQUEST_TIMEOUT_MS) || 30000;
const REQUESTER_GONE_GRACE_MS = Number(process.env.SCREEN_SHARE_REQUESTER_GRACE_MS) || 5000;
// Normal use is one or two a minute: a second tap on an open request is ignored.
const mayAsk = createLimit({ windowMs: 60 * 1000, max: 10 });
// "Is sharing": sent when a share starts and stops, a few times in a call.
const mayTell = createLimit({ windowMs: 60 * 1000, max: 60 });

// `${from}->${to}` -> { requestId, from, to, channelName, timer, createdAt, sent }
// Shared by every socket: the requester and the person asked are on
// different sockets (often different platforms).
const pendingRequests = new Map();

const keyOf = (from, to) => `${from}->${to}`;
const isId = (value) => typeof value === 'string' && isValidId(value);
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

// null when `me` may ask `other`, else what the answer says besides "offline".
// Nothing for a block: that looks like somebody who is not online.
const refusalFor = async (me, other) => {
    try {
        const [blocked, connects] = await Promise.all([
            isBlockedBetween(me, other),
            prisma.profileConnect.count({ where: { profile: me, connect: other } }),
        ]);
        if (!connects && !areInCall(me, other)) return { message: 'You can only ask people you are connected with.' };
        return blocked ? {} : null;
    } catch (err) {
        console.error('Screen share check failed:', err?.message || err);
        return {};
    }
};

// Takes the request off the list; null when this server does not hold it (it
// was answered, cancelled, timed out, or never made).
const takeRequest = ({ from, to, requestId }) => {
    const pending = pendingRequests.get(keyOf(from, to));
    return pending && (!requestId || pending.requestId === requestId) ? clearRequest(keyOf(from, to)) : null;
};

const ACTIONS = {
    cancel: (io, { from, to, requestId }) => {
        const request = takeRequest({ from, to, requestId });
        if (request?.sent) {
            io.to(to).emit('screen-share-request-cancelled', { requestId: request.requestId, from, reason: 'cancelled' });
        }
        return !!request;
    },
    answer: (io, { from, to, requestId, accepted, reason, socketId }) => {
        if (!takeRequest({ from, to, requestId })) return false;
        io.to(from).emit('screen-share-request-response', {
            requestId,
            from: to,
            status: accepted ? 'accepted' : 'declined',
            ...(reason ? { reason } : {}),
        });
        // Close the popup on the other devices of whoever answered.
        io.to(to).except(socketId).emit('screen-share-request-cancelled', {
            requestId, from, reason: 'answered_elsewhere',
        });
        return true;
    },
};

// With several servers an answer can reach one that does not hold the request.
// It asks the others, and only the one with the request acts on it: an answer
// to a request nobody made must not get through.
const SYNC_EVENT = 'screen-share:sync';
const syncedServers = new WeakSet();
const listenForSync = (io) => {
    if (syncedServers.has(io)) return;
    syncedServers.add(io);
    io.on(SYNC_EVENT, (message) => ACTIONS[message?.type]?.(io, message));
};
const act = (io, type, message) => {
    if (ACTIONS[type](io, message) || !peerServersConfigured()) return;
    io.serverSideEmit(SYNC_EVENT, { ...message, type });
};

module.exports = function screenShareSocket(io, socket, profileId) {
    const me = String(profileId);
    listenForSync(io);

    socket.on('screen-share-request', async ({ to, channelName } = {}) => {
        const refuse = (status, extra) =>
            socket.emit('screen-share-request-status', { to: isId(to) ? to : '', requestId: null, status, ...extra });
        if (!isId(to) || to === me) {
            refuse('invalid');
            return;
        }
        const target = to;
        const key = keyOf(me, target);
        const existing = pendingRequests.get(key);
        // One request at a time per pair: a second tap (or another of my
        // devices) while the first is unanswered is ignored.
        if (existing) {
            socket.emit('screen-share-request-status', { to: target, requestId: existing.requestId, status: 'pending' });
            return;
        }
        if (!mayAsk(me)) {
            refuse('offline', { message: 'You are asking very often. Please wait a minute.' });
            return;
        }
        const requestId = newRequestId();
        const channel = isChannelOf(channelName, me, target) ? channelName : '';
        const request = { requestId, from: me, to: target, channelName: channel, timer: null, createdAt: Date.now(), sent: false };
        // Registered before the await so a duplicate arriving meanwhile is
        // recognised as pending.
        pendingRequests.set(key, request);
        request.timer = setTimeout(() => {
            if (pendingRequests.get(key) !== request) return;
            clearRequest(key);
            io.to(me).emit('screen-share-request-response', { requestId, from: target, status: 'timeout' });
            io.to(target).emit('screen-share-request-cancelled', { requestId, from: me, reason: 'timeout' });
        }, REQUEST_TIMEOUT_MS);

        const [requester, refusal] = await Promise.all([findRequester(me), refusalFor(me, target)]);
        if (pendingRequests.get(key) !== request) return; // cancelled meanwhile
        // Nobody to ask (no connected device). With peer servers the other
        // person may be connected elsewhere, so always try there.
        if (refusal || (!peerServersConfigured() && !roomHasSockets(io, target))) {
            clearRequest(key);
            refuse('offline', refusal);
            return;
        }
        request.sent = true;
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
        if (isId(to)) act(io, 'cancel', { from: me, to, requestId });
    });

    // The person asked answers. `to` is the requester.
    socket.on('screen-share-response', ({ to, requestId, accepted, reason } = {}) => {
        if (!isId(to) || typeof requestId !== 'string' || !requestId) return;
        act(io, 'answer', {
            from: to,
            to: me,
            requestId,
            accepted: !!accepted,
            reason: typeof reason === 'string' && reason.length <= 64 ? reason : '',
            socketId: socket.id,
        });
    });

    // "X is sharing their screen" for the other side's call screen. The
    // picture itself comes over Agora; this only labels it sooner.
    socket.on('screen-share-state', ({ to, channelName, sharing } = {}) => {
        if (to === me || !isChannelOf(channelName, me, to) || !mayTell(me)) return;
        io.to(to).emit('screen-share-state', { from: me, channelName, sharing: !!sharing });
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
