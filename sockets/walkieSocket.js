const { prisma } = require('../utils/db');
const { isBlockedBetween } = require('../utils/blocks');
const { createLimit } = require('../utils/limits');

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
//   walkie:join    { peerId, auto?, relayOnly?, backlog? }   open the channel with a connect
//                    auto: joined by itself on an invite (never recorded as a choice,
//                    refused unless Auto join is on); relayOnly: this device has no
//                    WebRTC (the Android background service); backlog: it can play the
//                    words spoken before it joined
//   walkie:leave   { idle? }                  idle: nobody talked for a while (not the user's choice)
//   walkie:auto-join { peerId, on }           the Auto join switch for one connect
//   walkie:signal  { to, data }               WebRTC offer/answer/candidate to one device
//   walkie:talk    { talking }                ask for / release the floor
//   walkie:audio   { to: [socketId], seq, data, early? }  relayed audio chunk (floor holder only);
//                    early: nobody listens yet, keep it for the person who is joining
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
//   walkie:invite        { channel, from, fromName, fromProfilePic, autoJoin }
//                        autoJoin: the receiver joined with this person before and left
//                        Auto join on, so the device may join without asking
//   walkie:auto-join     { peerId, on }      my Auto join setting changed (all my devices)
//   walkie:auto-denied   { peerId, reason }  an auto join was refused: off | left | elsewhere | ended
//   walkie:invite-cancel { channel, from }
//   walkie:declined      { from }
//
// Auto join. The first time someone chooses to join with a connect (opens the
// channel or taps Join) is remembered (utils/walkieJoinStore). From then on an
// invite from that connect says autoJoin, and their device joins to listen
// without a question. It never talks by itself: the floor is only given on
// walkie:talk, which clients send from a press. Someone who left a session is
// not pulled back into that same session (channel.left); a new session, after
// everyone left, joins by itself again. Only one device per person joins by
// itself. People not looking at Connect get a push (pushNotifications
// .sendWalkieInvitePush), which the Android app handles with the app closed.

const FLOOR_MAX_MS = Number(process.env.WALKIE_FLOOR_MAX_MS) || 60000;
const INVITE_REPEAT_MS = Number(process.env.WALKIE_INVITE_REPEAT_MS) || 15000;
const PUSH_REPEAT_MS = Number(process.env.WALKIE_PUSH_REPEAT_MS) || 60000;
const RINGS_PER_MINUTE = Number(process.env.WALKIE_RINGS_PER_MINUTE) || 10;
const MAX_ID_LENGTH = 64;
const MAX_SIGNAL_BYTES = 16 * 1024;
const MAX_AUDIO_CHARS = 12 * 1024; // ~120 ms of 16 kHz mu-law, base64
// Words spoken before the other person's device has joined are kept this long.
const EARLY_MAX_CHUNKS = Number(process.env.WALKIE_EARLY_MAX_CHUNKS) || 150; // 15 s
const EARLY_MAX_AGE_MS = Number(process.env.WALKIE_EARLY_MAX_AGE_MS) || 20000;

// channel -> { id, pair: [a, b], members: Map<socketId, profileId>, holder, holderTimer, lastInvite, lastPush,
//              relayOnly: Set<socketId>, left: Set<profileId>, early: [{ from, profileId, seq, data, at }] }
const channels = new Map();

// INVITE_REPEAT_MS counts within one session. These go on when somebody closes
// and opens the channel again and again: at one person, and at all together.
const ringsAtOne = createLimit({ windowMs: 60 * 1000, max: RINGS_PER_MINUTE });
const ringsAtAll = createLimit({ windowMs: 60 * 1000, max: 3 * RINGS_PER_MINUTE });

const joinStore = () => require('../utils/walkieJoinStore');
// Looking at Connect on some device: the invite reaches them there, no push.
const isFocused = (profileId) => {
    try {
        return require('./presence').isProfileFocused(profileId) === true;
    } catch (_) {
        return false;
    }
};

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

/** Throws when the database can't tell. */
async function mayTalk(me, peer) {
    const [connects, blocked] = await Promise.all([
        prisma.profileConnect.count({ where: { profile: String(me), connect: String(peer) } }),
        // Blocking someone keeps the connection, but must close the line.
        isBlockedBetween(me, peer),
    ]);
    return connects > 0 && !blocked;
}

const areConnects = (me, peer) => mayTalk(me, peer).catch(() => false);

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

function sendPush(peer, card, autoJoin) {
    try {
        const { sendWalkieInvitePush } = require('../utils/pushNotifications');
        Promise.resolve(sendWalkieInvitePush(peer, {
            fromId: String(card?.id || ''),
            fromName: card?.fullName || '',
            fromPic: card?.profilePic || '',
            autoJoin: autoJoin === true,
        })).catch(() => {});
    } catch (_) { /* push is optional */ }
}

// May `peer`'s device join `from`'s session without asking?
async function autoJoinFor(channel, peer, from) {
    if (channel.left.has(String(peer))) return false;
    return joinStore().isAutoJoin(peer, from);
}

function otherOf(channel, profileId) {
    return channel.pair[0] === String(profileId) ? channel.pair[1] : channel.pair[0];
}

function peerPresent(channel, profileId) {
    for (const p of channel.members.values()) if (p === String(profileId)) return true;
    return false;
}

function memberOf(channel, socketId) {
    const member = { socketId, profileId: channel.members.get(socketId) };
    if (channel.relayOnly.has(socketId)) member.relayOnly = true;
    return member;
}

function memberList(channel) {
    return [...channel.members.keys()].map((socketId) => memberOf(channel, socketId));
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
    if (!ringsAtOne(`${from}:${peer}`) || !ringsAtAll(String(from))) return;
    const [card, autoJoin] = await Promise.all([profileCard(from), autoJoinFor(channel, peer, from)]);
    if (channels.get(channel.id) !== channel || peerPresent(channel, peer)) return;
    io.to(peer).emit('walkie:invite', {
        channel: channel.id,
        from: String(from),
        fromName: card?.fullName || 'Someone',
        fromProfilePic: card?.profilePic || '',
        autoJoin,
    });
    // Not connected, or connected but not looking at Connect (app in the
    // background or closed): a push, which the Android app can act on.
    if ((!roomHasSockets(io, peer) || !isFocused(peer)) && now - (channel.lastPush || 0) >= PUSH_REPEAT_MS) {
        channel.lastPush = now;
        sendPush(peer, card || { id: from }, autoJoin);
    }
}

// chose: the person closed it themselves (not a lost connection or a quiet
// session ending), so this session must not pull them back in.
function leave(io, socket, chose) {
    const channelId = socket.data?.walkieChannel;
    if (!channelId) return;
    socket.data.walkieChannel = null;
    const channel = channels.get(channelId);
    if (!channel) return;
    const profileId = channel.members.get(socket.id);
    channel.members.delete(socket.id);
    channel.relayOnly.delete(socket.id);
    if (chose && profileId && !peerPresent(channel, profileId)) channel.left.add(profileId);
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

const NOT_CONNECTED = 'You can only use walkie-talkie with your connects.';

/** Ends a session of two people who are no longer connects, or of whom one blocked the other. */
function closeChannel(io, channel) {
    if (channels.get(channel.id) !== channel) return;
    channels.delete(channel.id);
    if (channel.holderTimer) clearTimeout(channel.holderTimer);
    const members = [...channel.members];
    for (const [socketId, profileId] of members) {
        const socket = io.sockets.sockets.get(socketId);
        if (socket) socket.data.walkieChannel = null;
        // The voice goes from device to device: each one drops its links to the others.
        emitToMembers(io, channel, 'walkie:peer-left', { channel: channel.id, socketId, profileId }, socketId);
        io.to(socketId).emit('walkie:error', { code: 'not_connected', message: NOT_CONNECTED });
    }
    for (const person of channel.pair) {
        if (!peerPresent(channel, person)) io.to(person).emit('walkie:invite-cancel', { channel: channel.id, from: otherOf(channel, person) });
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
        Promise.all([profileCard(from), autoJoinFor(channel, me, from), areConnects(me, from)]).then(([card, autoJoin, allowed]) => {
            if (!allowed || channels.get(channel.id) !== channel || peerPresent(channel, me)) return;
            socket.emit('walkie:invite', {
                channel: channel.id, from, fromName: card?.fullName || 'Someone', fromProfilePic: card?.profilePic || '', autoJoin,
            });
        }).catch(() => {});
    }

    socket.on('walkie:join', async ({ peerId, auto, relayOnly, backlog } = {}) => {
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
            if (socket.data.walkieAttempt === attempt) fail('not_connected', NOT_CONNECTED);
            return;
        }
        const isAuto = auto === true;
        const denyAuto = (reason) => socket.emit('walkie:auto-denied', { peerId: peer, reason });
        // A join the person chose is remembered (the first one turns Auto join
        // on). One a device made by itself is only let in while that is on.
        let autoJoin = false;
        try {
            autoJoin = isAuto ? await joinStore().isAutoJoin(me, peer) : await joinStore().rememberJoin(me, peer);
        } catch (_) { /* the walkie-talkie works without the memory */ }
        if (!socket.connected || socket.data.walkieAttempt !== attempt) return;
        const id = channelIdOf(me, peer);
        if (isAuto) {
            const open = channels.get(id);
            let reason = null;
            if (!autoJoin) reason = 'off';
            else if (!open || !peerPresent(open, peer)) reason = 'ended';
            else if (open.left.has(me)) reason = 'left';
            else if (peerPresent(open, me) && !open.members.has(socket.id)) reason = 'elsewhere';
            if (reason) {
                denyAuto(reason);
                return;
            }
        }
        if (socket.data.walkieChannel && socket.data.walkieChannel !== id) leave(io, socket, true);
        let channel = channels.get(id);
        if (!channel) {
            channel = {
                id, pair: [me, peer].sort(), members: new Map(), holder: null, holderTimer: null, lastInvite: 0, lastPush: 0,
                relayOnly: new Set(), left: new Set(), early: [],
            };
            channels.set(id, channel);
        }
        const rejoin = channel.members.has(socket.id);
        const wasPresent = peerPresent(channel, me);
        channel.members.set(socket.id, me);
        if (relayOnly === true) channel.relayOnly.add(socket.id);
        else channel.relayOnly.delete(socket.id);
        if (!isAuto) channel.left.delete(me);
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
            autoJoin,
        });
        // What the other person said while this device was still joining.
        if (channel.early.length) {
            const fresh = channel.early.filter((c) => c.profileId !== me && Date.now() - c.at < EARLY_MAX_AGE_MS);
            if (fresh.length && backlog === true) {
                fresh.forEach((c, index) => socket.emit('walkie:audio', {
                    from: c.from, profileId: c.profileId, seq: c.seq, data: c.data, backlog: true, last: index === fresh.length - 1,
                }));
            }
            if (fresh.length) channel.early = channel.early.filter((c) => c.profileId === me);
        }
        // A device that joins again (its page reloaded) starts new voice links,
        // so the others must drop their old link to it and make a new one too.
        if (rejoin) emitToMembers(io, channel, 'walkie:peer-left', { channel: id, socketId: socket.id, profileId: me }, socket.id);
        emitToMembers(io, channel, 'walkie:peer-joined', { channel: id, ...memberOf(channel, socket.id) }, socket.id);
        // My other devices can drop their "join?" popup now.
        if (!wasPresent) socket.to(me).emit('walkie:invite-cancel', { channel: id, from: peer });
        if (!peerPresent(channel, peer)) invite(io, channel, me);
    });

    socket.on('walkie:leave', ({ idle } = {}) => {
        nextAttempt(); // calls off a join that is still being checked
        leave(io, socket, idle !== true);
    });

    // The Auto join switch, per connect. Only ever the person's own setting.
    socket.on('walkie:auto-join', async ({ peerId, on } = {}) => {
        if (!validId(peerId) || String(peerId) === me) return;
        const peer = String(peerId);
        try {
            if (!(await areConnects(me, peer))) return;
            const value = await joinStore().setAutoJoin(me, peer, on === true);
            io.to(me).emit('walkie:auto-join', { peerId: peer, on: value });
        } catch (_) {
            fail('unavailable', 'Could not save that. Try again.');
        }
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
            // The first words can't wait for the database, so the floor is given
            // at once. When it can't tell, the next press asks again.
            const peer = otherOf(channel, me);
            mayTalk(me, peer).then((allowed) => {
                if (!allowed) return closeChannel(io, channel);
                // Nobody on the other side yet: knock again.
                if (channels.get(channel.id) === channel && !peerPresent(channel, peer)) return invite(io, channel, me);
                return undefined;
            }).catch(() => {});
        } else if (channel.holder === socket.id) {
            setFloor(io, channel, null);
        }
    });

    socket.on('walkie:audio', ({ to, seq, data, early } = {}) => {
        const channel = myChannel();
        if (!channel || channel.holder !== socket.id) return;
        if (typeof data !== 'string' || !data.length || data.length > MAX_AUDIO_CHARS) return;
        const targets = Array.isArray(to) ? to.slice(0, 16) : [];
        const payload = { from: socket.id, profileId: me, seq: Number(seq) || 0, data };
        // Nobody on the other side yet (their device is still joining): keep
        // the words for them instead of losing the start of the sentence.
        if (early === true && !targets.length && !peerPresent(channel, otherOf(channel, me))) {
            const now = Date.now();
            channel.early = channel.early.filter((c) => now - c.at < EARLY_MAX_AGE_MS);
            if (channel.early.length < EARLY_MAX_CHUNKS) channel.early.push({ ...payload, at: now });
            return;
        }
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
        // "Not now" holds for this session: no joining by itself after it.
        channel.left.add(me);
        emitToMembers(io, channel, 'walkie:declined', { from: me });
        socket.to(me).emit('walkie:invite-cancel', { channel: channel.id, from: String(to) });
    });

    socket.on('disconnect', () => leave(io, socket, false));
};

// Exposed for tests.
module.exports.channels = channels;
module.exports.channelIdOf = channelIdOf;
module.exports.iceServers = iceServers;
