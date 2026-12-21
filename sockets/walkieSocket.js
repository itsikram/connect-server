const { prisma } = require('../utils/db');

// Walkie-talkie: push-to-talk voice between two connects.
//
// The voice itself goes peer to peer over WebRTC. When both devices are on
// the same Wi-Fi/LAN, WebRTC picks their local addresses and the audio never
// leaves the local network; across the internet it goes direct through STUN
// (or a TURN server when one is configured). When no direct path can be made
// (strict mobile NATs, no TURN), the talker sends small compressed audio
// chunks through this server instead ("server relay").
//
// This module only does the signalling: who is in a channel, the WebRTC
// offer/answer/candidates between two devices, the floor (one talker at a
// time) and the relayed audio chunks. Peers are devices (socket ids), so the
// same person can listen on a phone and a laptop at once.
//
// Client -> server
//   walkie:join    { peerId }                 open the channel with a connect
//   walkie:leave   {}
//   walkie:signal  { to, data }               WebRTC offer/answer/candidate to one device
//   walkie:talk    { talking }                ask for / release the floor
//   walkie:audio   { to: [socketId], seq, data }  relayed audio chunk (floor holder only)
//   walkie:decline { to }                     turn down an invite
// Server -> client
//   walkie:joined       { channel, peerId, selfId, members: [{ socketId, profileId }], holder, iceServers, peerOnline }
//   walkie:error        { code, message }
//   walkie:peer-joined  { channel, socketId, profileId }
//   walkie:peer-left    { channel, socketId, profileId }
//   walkie:signal       { from, profileId, data }
//   walkie:floor        { channel, holder, holderProfileId }   holder = socketId or null
//   walkie:floor-denied { channel, holder, holderProfileId }
//   walkie:audio        { from, profileId, seq, data }
//   walkie:invite        { channel, from, fromName, fromProfilePic }
//   walkie:invite-cancel { channel, from }
//   walkie:declined      { from }

const FLOOR_MAX_MS = Number(process.env.WALKIE_FLOOR_MAX_MS) || 60000;
const INVITE_REPEAT_MS = Number(process.env.WALKIE_INVITE_REPEAT_MS) || 15000;
const PUSH_REPEAT_MS = Number(process.env.WALKIE_PUSH_REPEAT_MS) || 60000;
const MAX_ID_LENGTH = 64;
const MAX_SIGNAL_BYTES = 16 * 1024;
const MAX_AUDIO_CHARS = 12 * 1024; // ~120 ms of 16 kHz mu-law, base64

// channel -> { id, pair: [a, b], members: Map<socketId, profileId>, holder, holderTimer, lastInvite, lastPush }
const channels = new Map();

const validId = (value) => (typeof value === 'string' || typeof value === 'number')
    && String(value).length > 0 && String(value).length <= MAX_ID_LENGTH;
const channelIdOf = (a, b) => `walkie:${[String(a), String(b)].sort().join(':')}`;
const roomHasSockets = (io, room) => (io.sockets.adapter.rooms.get(String(room))?.size || 0) > 0;

// STUN finds the public address for internet calls; LAN calls need nothing.
// A TURN server (WALKIE_TURN_URL or WALKIE_ICE_SERVERS) carries the audio when
// both sides are behind strict NATs; without one the server relay takes over.
function iceServers() {
    const raw = process.env.WALKIE_ICE_SERVERS;
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length) return parsed;
        } catch (_) { /* fall through to the defaults */ }
    }
    const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    if (process.env.WALKIE_TURN_URL) {
        list.push({
            urls: process.env.WALKIE_TURN_URL.split(',').map((u) => u.trim()).filter(Boolean),
            username: process.env.WALKIE_TURN_USERNAME || '',
            credential: process.env.WALKIE_TURN_CREDENTIAL || '',
        });
    }
    return list;
}

async function areConnects(me, peer) {
    try {
        const [connects, blocks] = await Promise.all([
            prisma.profileConnect.count({ where: { profile: String(me), connect: String(peer) } }),
            // Blocking someone keeps the connection, but must close the line.
            prisma.block.count({
                where: {
                    OR: [
                        { profile: String(me), blocked: String(peer) },
                        { profile: String(peer), blocked: String(me) },
                    ],
                },
            }),
        ]);
        return connects > 0 && blocks === 0;
    } catch (_) {
        return false;
    }
}

async function profileCard(id) {
    try {
        return await prisma.profile.findUnique({
            where: { id: String(id) },
            select: { id: true, fullName: true, profilePic: true },
        });
    } catch (_) {
        return null;
    }
}

function sendPush(peer, card) {
    try {
        const { sendPushToProfile } = require('../utils/pushNotifications');
        Promise.resolve(sendPushToProfile(peer, {
            title: 'Walkie-talkie',
            body: `${card?.fullName || 'Someone'} wants to talk on walkie-talkie`,
            data: { type: 'walkie_invite', from: String(card?.id || ''), fromName: card?.fullName || '' },
        })).catch(() => {});
    } catch (_) { /* push is optional */ }
}

function otherOf(channel, profileId) {
    return channel.pair[0] === String(profileId) ? channel.pair[1] : channel.pair[0];
}

function peerPresent(channel, profileId) {
    for (const p of channel.members.values()) if (p === String(profileId)) return true;
    return false;
}

function memberList(channel) {
    return [...channel.members.entries()].map(([socketId, profileId]) => ({ socketId, profileId }));
}

function emitToMembers(io, channel, event, payload, exceptSocketId) {
    for (const socketId of channel.members.keys()) {
        if (socketId !== exceptSocketId) io.to(socketId).emit(event, payload);
    }
}

function setFloor(io, channel, holder) {
    if (channel.holderTimer) clearTimeout(channel.holderTimer);
    channel.holderTimer = null;
    channel.holder = holder;
    if (holder) {
        // A talker whose release never arrives (crash, lost network) loses
        // the floor after FLOOR_MAX_MS.
        channel.holderTimer = setTimeout(() => {
            if (channel.holder === holder) setFloor(io, channel, null);
        }, FLOOR_MAX_MS);
    }
    emitToMembers(io, channel, 'walkie:floor', {
        channel: channel.id,
        holder: channel.holder,
        holderProfileId: channel.holder ? channel.members.get(channel.holder) || null : null,
    });
}

async function invite(io, channel, from) {
    const peer = otherOf(channel, from);
    const now = Date.now();
    if (now - (channel.lastInvite || 0) < INVITE_REPEAT_MS) return;
    channel.lastInvite = now;
    const card = await profileCard(from);
    if (!channels.has(channel.id) || peerPresent(channel, peer)) return;
    io.to(peer).emit('walkie:invite', {
        channel: channel.id,
        from: String(from),
        fromName: card?.fullName || 'Someone',
        fromProfilePic: card?.profilePic || '',
    });
    if (!roomHasSockets(io, peer) && now - (channel.lastPush || 0) >= PUSH_REPEAT_MS) {
        channel.lastPush = now;
        sendPush(peer, card || { id: from });
    }
}

function leave(io, socket) {
    const channelId = socket.data?.walkieChannel;
    if (!channelId) return;
    socket.data.walkieChannel = null;
    const channel = channels.get(channelId);
    if (!channel) return;
    const profileId = channel.members.get(socket.id);
    channel.members.delete(socket.id);
    if (channel.holder === socket.id) setFloor(io, channel, null);
    emitToMembers(io, channel, 'walkie:peer-left', { channel: channelId, socketId: socket.id, profileId });
    if (profileId && !peerPresent(channel, profileId)) {
        // The inviter is gone: close the "join?" popup on the other side.
        io.to(otherOf(channel, profileId)).emit('walkie:invite-cancel', { channel: channelId, from: profileId });
    }
    if (!channel.members.size) {
        if (channel.holderTimer) clearTimeout(channel.holderTimer);
        channels.delete(channelId);
    }
}

module.exports = function walkieSocket(io, socket, profileId) {
    const me = String(profileId);
    const fail = (code, message) => socket.emit('walkie:error', { code, message });
    const nextAttempt = () => {
        socket.data.walkieAttempt = (socket.data.walkieAttempt || 0) + 1;
        return socket.data.walkieAttempt;
    };
    const myChannel = () => {
        const id = socket.data?.walkieChannel;
        const channel = id ? channels.get(id) : null;
        return channel && channel.members.has(socket.id) ? channel : null;
    };

    // Someone opened a channel with me while I was offline: offer it now.
    for (const channel of channels.values()) {
        if (!channel.pair.includes(me) || !channel.members.size || peerPresent(channel, me)) continue;
        const from = otherOf(channel, me);
        profileCard(from).then((card) => {
            if (!channels.has(channel.id) || peerPresent(channel, me)) return;
            socket.emit('walkie:invite', {
                channel: channel.id, from, fromName: card?.fullName || 'Someone', fromProfilePic: card?.profilePic || '',
            });
        });
    }

    socket.on('walkie:join', async ({ peerId } = {}) => {
        if (!validId(peerId) || String(peerId) === me) {
            fail('invalid', 'Pick someone to talk to.');
            return;
        }
        const peer = String(peerId);
        // The check below waits on the database. A leave (or a join with someone
        // else) sent meanwhile must win: without this the device stayed in the
        // channel as a ghost after a quick open and close.
        const attempt = nextAttempt();
        if (!(await areConnects(me, peer))) {
            if (socket.data.walkieAttempt === attempt) fail('not_connected', 'You can only use walkie-talkie with your connects.');
            return;
        }
        if (!socket.connected || socket.data.walkieAttempt !== attempt) return;
        const id = channelIdOf(me, peer);
        if (socket.data.walkieChannel && socket.data.walkieChannel !== id) leave(io, socket);
        let channel = channels.get(id);
        if (!channel) {
            channel = { id, pair: [me, peer].sort(), members: new Map(), holder: null, holderTimer: null, lastInvite: 0, lastPush: 0 };
            channels.set(id, channel);
        }
        const rejoin = channel.members.has(socket.id);
        const wasPresent = peerPresent(channel, me);
        channel.members.set(socket.id, me);
        socket.data.walkieChannel = id;
        socket.emit('walkie:joined', {
            channel: id,
            peerId: peer,
            selfId: socket.id,
            members: memberList(channel).filter((m) => m.socketId !== socket.id),
            holder: channel.holder,
            holderProfileId: channel.holder ? channel.members.get(channel.holder) || null : null,
            iceServers: iceServers(),
            peerOnline: roomHasSockets(io, peer),
        });
        // A device that joins again (its page reloaded) starts new voice links,
        // so the others must drop their old link to it and make a new one too.
        if (rejoin) emitToMembers(io, channel, 'walkie:peer-left', { channel: id, socketId: socket.id, profileId: me }, socket.id);
        emitToMembers(io, channel, 'walkie:peer-joined', { channel: id, socketId: socket.id, profileId: me }, socket.id);
        // My other devices can drop their "join?" popup now.
        if (!wasPresent) socket.to(me).emit('walkie:invite-cancel', { channel: id, from: peer });
        if (!peerPresent(channel, peer)) invite(io, channel, me);
    });

    socket.on('walkie:leave', () => {
        nextAttempt(); // calls off a join that is still being checked
        leave(io, socket);
    });

    socket.on('walkie:signal', ({ to, data } = {}) => {
        const channel = myChannel();
        if (!channel || !validId(to) || !channel.members.has(String(to)) || String(to) === socket.id) return;
        let size = 0;
        try { size = JSON.stringify(data ?? null).length; } catch (_) { return; }
        if (size > MAX_SIGNAL_BYTES) return;
        io.to(String(to)).emit('walkie:signal', { from: socket.id, profileId: me, data });
    });

    socket.on('walkie:talk', ({ talking } = {}) => {
        const channel = myChannel();
        if (!channel) return;
        if (talking) {
            if (channel.holder && channel.holder !== socket.id) {
                socket.emit('walkie:floor-denied', {
                    channel: channel.id,
                    holder: channel.holder,
                    holderProfileId: channel.members.get(channel.holder) || null,
                });
                return;
            }
            setFloor(io, channel, socket.id);
            // Nobody on the other side yet: knock again.
            if (!peerPresent(channel, otherOf(channel, me))) invite(io, channel, me);
        } else if (channel.holder === socket.id) {
            setFloor(io, channel, null);
        }
    });

    socket.on('walkie:audio', ({ to, seq, data } = {}) => {
        const channel = myChannel();
        if (!channel || channel.holder !== socket.id) return;
        if (typeof data !== 'string' || !data.length || data.length > MAX_AUDIO_CHARS) return;
        const targets = Array.isArray(to) ? to.slice(0, 16) : [];
        const payload = { from: socket.id, profileId: me, seq: Number(seq) || 0, data };
        for (const target of targets) {
            if (!validId(target) || target === socket.id || !channel.members.has(String(target))) continue;
            // Volatile: a chunk that can't go out now is dropped, not queued
            // behind newer ones (stale audio is worse than a gap).
            io.to(String(target)).volatile.emit('walkie:audio', payload);
        }
    });

    socket.on('walkie:decline', ({ to } = {}) => {
        if (!validId(to) || String(to) === me) return;
        const channel = channels.get(channelIdOf(me, to));
        if (!channel) return;
        emitToMembers(io, channel, 'walkie:declined', { from: me });
        socket.to(me).emit('walkie:invite-cancel', { channel: channel.id, from: String(to) });
    });

    socket.on('disconnect', () => leave(io, socket));
};

// Exposed for tests.
module.exports.channels = channels;
module.exports.channelIdOf = channelIdOf;
module.exports.iceServers = iceServers;
