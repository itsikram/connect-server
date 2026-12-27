const { prisma, populated } = require('../utils/db')

// Name + picture of a profile (null when there is no such profile).
// Name and photo for call screens and pushes. Cached briefly: ringing must
// not wait on the database for someone who called (or was called) a moment
// ago. A rename shows up within the cache time.
const CALL_PROFILE_TTL_MS = 5 * 60 * 1000;
const callProfileCache = new Map();
const findCallProfile = async (id) => {
    if (!id) return null;
    const key = String(id);
    const hit = callProfileCache.get(key);
    if (hit && Date.now() - hit.at < CALL_PROFILE_TTL_MS) return hit.profile;
    const profile = await prisma.profile.findUnique({
        where: { id: key },
        select: { id: true, fullName: true, profilePic: true },
    });
    if (profile) {
        if (callProfileCache.size > 5000) callProfileCache.clear();
        callProfileCache.set(key, { profile, at: Date.now() });
    }
    return profile;
}
const { sendPushToProfile } = require('../utils/pushNotifications')
const { sendWebPushToProfile } = require('../utils/webPush')
const { getIncomingCallAlertForProfile } = require('../utils/ringtone')
const { peerServersConfigured } = require('../utils/peerSocketAdapter')
const config = require('../config/config.json');
const { registerCallRecording, clearCallRecording } = require('./callRecording');

// How long an unanswered call rings before it becomes a missed call.
const RING_TIMEOUT_MS = Number(process.env.CALL_RING_TIMEOUT_MS) || 60000;
// Accepted calls whose end event never arrived (app killed, network lost) are
// dropped after this long so the registry cannot grow without bound.
const STALE_CALL_MS = 6 * 60 * 60 * 1000;
// How long a ringing call survives its caller's socket disconnecting.
const CALLER_DISCONNECT_GRACE_MS = Number(process.env.CALLER_DISCONNECT_GRACE_MS) || 10000;
// Two people calling each other: how long the device whose call was closed gets
// to clear its call screen before the other person's call rings on it.
const CROSSED_RING_DELAY_MS = Number(process.env.CALL_CROSSED_RING_DELAY_MS) || 700;
// How long a finished call is remembered. A phone or browser may ask about it
// (callState) long after it ended: a notification opened late.
const FINISHED_CALL_MEMORY_MS = 10 * 60 * 1000;

// Call state MUST be shared by every socket. The caller and callee are on
// different sockets (often different platforms: web / Expo), so per-socket
// state meant the callee's answer never cleared the caller's missed-call
// timer and the caller never knew the call had been accepted.
//
// channelName -> {
//   channelName, callerId, calleeId, callerSocketId, isAudio,
//   accepted, answeredSocketId, createdAt, acceptedAt, timer, logged,
//   recording (sockets/callRecording.js), recordAsks
// }
const activeCalls = new Map();
// Fallback dedupe for call-log messages when no call record exists
// (e.g. the server restarted mid-call). key -> timestamp
const recentCallLogs = new Map();
// channelName -> timestamp for calls that already finished, so a late
// duplicate cancel/end (some clients send both) does not re-push or re-log.
const finishedCalls = new Map();
// Calls whose other phones were told to stop ringing (channel -> when).
const stoppedElsewhere = new Map();

const callTypeOf = (isAudio) => (isAudio ? 'audio' : 'video');
const getRoomKey = (a, b) => [String(a), String(b)].sort().join('_');

const pruneStaleCalls = () => {
    const now = Date.now();
    for (const [channelName, call] of activeCalls.entries()) {
        if (now - call.createdAt > STALE_CALL_MS) {
            if (call.timer) clearTimeout(call.timer);
            clearCallRecording(call);
            activeCalls.delete(channelName);
        }
    }
    for (const [key, ts] of recentCallLogs.entries()) {
        if (now - ts > 30000) recentCallLogs.delete(key);
    }
    for (const [key, ts] of finishedCalls.entries()) {
        if (now - ts > FINISHED_CALL_MEMORY_MS) finishedCalls.delete(key);
    }
    for (const [key, ts] of stoppedElsewhere.entries()) {
        if (now - ts > FINISHED_CALL_MEMORY_MS) stoppedElsewhere.delete(key);
    }
};

const clearCallTimer = (call) => {
    if (call?.timer) {
        clearTimeout(call.timer);
        call.timer = null;
    }
};

const removeCall = (channelName) => {
    const call = activeCalls.get(channelName);
    if (call) {
        clearCallTimer(call);
        clearCallRecording(call);
        finishedCalls.set(String(channelName), Date.now());
    }
    activeCalls.delete(channelName);
    return call;
};

const wasFinished = (channelName) => !!channelName && finishedCalls.has(String(channelName));

const roomHasSockets = (io, room) => (io.sockets.adapter.rooms.get(String(room))?.size || 0) > 0;

const isParticipant = (call, profileId) =>
    !!call && (call.callerId === String(profileId) || call.calleeId === String(profileId));

// Another live call that `profileId` is part of (other than `exceptChannel`).
// A ringing call always counts. An accepted call only counts while the other
// participant is still connected, so a call whose end event never arrived
// (app killed mid-call) cannot leave someone "busy" for hours.
const findBusyCall = (io, profileId, exceptChannel) => {
    const id = String(profileId);
    for (const call of activeCalls.values()) {
        if (call.channelName === String(exceptChannel)) continue;
        if (call.callerId !== id && call.calleeId !== id) continue;
        if (!call.accepted) return call;
        const peer = call.callerId === id ? call.calleeId : call.callerId;
        if (roomHasSockets(io, peer)) return call;
    }
    return null;
};

// The call a client event refers to, if `me` takes part in it. Clients send
// the channelName of their call; an event for a channel that is not (or no
// longer) registered is a late event of an earlier call and must not touch
// the call the same two people are in now. Only events without a channel
// (very old clients) fall back to the most recent call between the pair.
const findCall = (channelName, me, other) => {
    if (channelName) {
        const call = activeCalls.get(String(channelName)) || null;
        return isParticipant(call, me) ? call : null;
    }
    if (!me || !other) return null;
    let latest = null;
    for (const call of activeCalls.values()) {
        const samePair =
            (call.callerId === String(me) && call.calleeId === String(other)) ||
            (call.callerId === String(other) && call.calleeId === String(me));
        if (samePair && (!latest || call.createdAt > latest.createdAt)) latest = call;
    }
    return latest;
};

// A call registered on this server under `channelName` that `me` is not part
// of. Events for it are someone else's guess at the channel name and are
// dropped (only channels with no record here are relayed, for calls held by
// another server).
const isOthersCall = (channelName, me) => {
    const call = channelName ? activeCalls.get(String(channelName)) : null;
    return !!call && !isParticipant(call, me);
};

async function sendIncomingCallWebPush(to, {
    isAudio,
    callerId,
    callerName,
    callerProfilePic,
    channelName,
}) {
    const audio = !!isAudio;
    const name = callerName || 'Someone';
    const alert = await getIncomingCallAlertForProfile(to, callerId);
    return sendWebPushToProfile(to, {
        title: audio ? 'Incoming audio call' : 'Incoming video call',
        body: `${name} is calling`,
        icon: callerProfilePic || '/apple-touch-icon.png',
        link: `/message/${callerId}`,
        type: 'incoming_call',
        tag: `incoming-call-${channelName || Date.now()}`,
        requireInteraction: true,
        urgency: 'high',
        ttl: 120, // ring window — don't deliver stale calls hours later
        silent: false,
        sound: alert.webSrc,
        vibrate: [300, 100, 300, 100, 300],
        actions: [
            { action: 'accept_call', title: 'Accept' },
            { action: 'reject_call', title: 'Reject' },
        ],
        data: {
            type: 'incoming_call',
            isAudio: audio ? 'true' : 'false',
            callerId: String(callerId),
            callerName: name,
            callerProfilePic: callerProfilePic || '',
            channelName: channelName || '',
            ringtoneId: String(alert.id),
            ringtoneSrc: alert.webSrc,
            url: `/message/${callerId}`,
            link: `/message/${callerId}`,
        },
    });
}

async function sendMissedCallPush(calleeId, callerId, isAudio, channelName) {
    const label = isAudio ? 'audio' : 'video';
    const article = isAudio ? 'an' : 'a';
    let callerName = '';
    try {
        callerName = (await findCallProfile(callerId))?.fullName || '';
    } catch (e) { }
    const body = callerName ? `${callerName} tried to reach you` : `You missed ${article} ${label} call`;
    try {
        await sendPushToProfile(calleeId, {
            title: `Missed ${label} call`,
            body,
            // callerId/senderId let the app open the right chat on tap.
            data: {
                type: 'missed_call',
                isVideo: isAudio ? 'false' : 'true',
                callerId: String(callerId),
                senderId: String(callerId),
                channelName: String(channelName || ''),
            }
        });
    } catch (e) { }
    try {
        await sendWebPushToProfile(calleeId, {
            title: `Missed ${label} call`,
            body,
            type: 'missed_call',
            tag: `missed-call-${channelName || Date.now()}`,
            link: `/message/${callerId}`,
            data: {
                type: 'missed_call',
                isVideo: isAudio ? 'false' : 'true',
                callerId: String(callerId),
                senderId: String(callerId),
                channelName: String(channelName || ''),
                url: `/message/${callerId}`,
            },
        });
    } catch (e) { }
}

// Someone answered or declined on one of their devices. Where Connect is open
// the others hear it over the socket; a phone where it is closed rings because
// of a push and only another push stops it (it rang on through the whole call).
// It goes out as a missed_call, the one push every installed app stops ringing
// for: those show "Call answered", newer ones read `callHandled` and show
// nothing. `pushToken` is the answering phone's own push address, so that it is
// left out: '' from a website, undefined from an app too old to say, and then
// nothing is sent (its own screen would show "Call answered" in every call).
async function stopRingingElsewhere(calleeId, callerId, isAudio, channelName, how, pushToken, callerName) {
    if (!channelName || typeof pushToken !== 'string') return;
    const key = String(channelName);
    if (stoppedElsewhere.has(key)) return;
    stoppedElsewhere.set(key, Date.now());
    const label = isAudio ? 'Audio' : 'Video';
    let name = callerName;
    if (!name) name = (await findCallProfile(callerId).catch(() => null))?.fullName;
    const title = how === 'declined' ? 'Call declined' : 'Call answered';
    const body = name ? `${label} call from ${name}` : `${label} call`;
    const data = {
        type: 'missed_call',
        callHandled: how,
        isVideo: isAudio ? 'false' : 'true',
        callerId: String(callerId),
        senderId: String(callerId),
        channelName: key,
    };
    await Promise.all([
        sendPushToProfile(calleeId, { title, body, data, exceptToken: pushToken }),
        sendWebPushToProfile(calleeId, {
            title,
            body,
            type: 'missed_call',
            tag: `missed-call-${key}`,
            link: `/message/${callerId}`,
            silent: true,
            ttl: 60, // pointless once the ringing would have ended anyway
            data: { ...data, url: `/message/${callerId}` },
        }),
    ].map((sending) => Promise.resolve(sending).catch(() => {})));
}

// Persist a call-log chat message and deliver it to both participants on
// every device. io.to([...rooms]) delivers once per socket even when a
// socket is in several of the rooms.
async function logCallMessage(io, { callerId, calleeId, isAudio, callEvent, duration, call }) {
    const callType = callTypeOf(isAudio);
    const key = `${getRoomKey(callerId, calleeId)}:${callType}`;
    if (call) {
        if (call.logged) return;
        call.logged = true;
    } else {
        const last = recentCallLogs.get(key) || 0;
        if (Date.now() - last < 10000) return;
    }
    recentCallLogs.set(key, Date.now());

    try {
        const room = getRoomKey(callerId, calleeId);
        const label = isAudio ? 'audio' : 'video';
        const message = callEvent === 'missed'
            ? `Missed ${label} call`
            : `${isAudio ? 'Audio' : 'Video'} call ended`;
        const updatedMessage = populated(
            await prisma.message.create({
                data: {
                    room,
                    senderId: String(callerId),
                    receiverId: String(calleeId),
                    message,
                    messageType: 'call',
                    callType,
                    callEvent,
                    ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
                },
                include: { parentDoc: true },
            }),
            'parent'
        );
        // Sent to the callee: public fields only (as for chat messages).
        const senderProfile = callerId
            ? populated(
                await prisma.profile.findUnique({
                    where: { id: String(callerId) },
                    select: {
                        id: true, fullName: true, displayName: true, username: true, nickname: true, profilePic: true,
                        isVerified: true, isOfficial: true, isActive: true, lastActive: true, user: true,
                        userDoc: { select: { id: true, firstName: true, surname: true } },
                    },
                }),
                'user'
            )
            : null;
        const senderName = `${senderProfile?.user?.firstName || ''} ${senderProfile?.user?.surname || ''}`.trim();
        const senderPP = senderProfile?.profilePic || config?.defaultProfile;
        io.to([room, String(callerId), String(calleeId)]).emit('newMessage', {
            updatedMessage, senderName, senderPP, chatPage: true, isRealTime: true,
        });
        io.to([String(callerId), String(calleeId)]).emit('newMessageToUser', {
            updatedMessage, senderName, senderPP, chatPage: false, connectProfile: senderProfile, isRealTime: true,
        });
    } catch (err) {
        console.error('Failed to log call message:', err?.message || err);
    }
}

// Close a call this server holds after it ended somewhere else (another
// server, see applyCallSync): send the missed-call push and write the log.
async function closeCallRecord(io, call, reason) {
    removeCall(call.channelName);
    const accepted = !!call.accepted;
    if (!accepted && reason !== 'declined') {
        await sendMissedCallPush(call.calleeId, call.callerId, call.isAudio, call.channelName);
    }
    const duration = accepted && call.acceptedAt
        ? Math.round((Date.now() - call.acceptedAt) / 1000)
        : undefined;
    await logCallMessage(io, {
        callerId: call.callerId,
        calleeId: call.calleeId,
        isAudio: call.isAudio,
        callEvent: accepted ? 'ended' : 'missed',
        duration,
        call,
    });
}

// A call is registered on the server its caller is connected to. Behind a
// load balancer (or with PEER_SERVERS) the other person's answer or hang-up
// can reach a different server, which has no record of the call. That server
// still relays the event to the people in the call (the peer adapter carries
// it) and tells the other servers, so the one holding the record stops its
// ring timer (otherwise it ended every such call a minute in) or closes and
// logs the call.
const CALL_SYNC_EVENT = 'calls:sync';
const syncedServers = new WeakSet();

const publishCallSync = (io, message) => {
    if (!peerServersConfigured()) return;
    try {
        io.serverSideEmit(CALL_SYNC_EVENT, message);
    } catch (err) {
        console.warn('Call sync to peer servers failed:', err?.message || err);
    }
};

async function applyCallSync(io, { type, channelName, by, reason, isAudio } = {}) {
    if (!channelName || !by) return;
    const call = activeCalls.get(String(channelName));
    if (!call) {
        // Answered on another server after the call ended here (cancelled,
        // timed out): close the answering device's call screen.
        if (type === 'answered' && wasFinished(channelName)) {
            io.to(String(by)).emit(`${callTypeOf(isAudio)}-call-cancelled`, {
                to: String(by), channelName: String(channelName), reason: 'ended',
            });
        }
        return;
    }
    if (!isParticipant(call, by)) return;
    if (type === 'answered') {
        if (call.accepted) return;
        call.accepted = true;
        call.acceptedAt = call.acceptedAt || Date.now();
        clearCallTimer(call);
        return;
    }
    if (type === 'finished') {
        await closeCallRecord(io, call, reason);
    }
}

const listenForCallSync = (io) => {
    if (syncedServers.has(io)) return;
    syncedServers.add(io);
    io.on(CALL_SYNC_EVENT, (message) => {
        applyCallSync(io, message).catch((err) => {
            console.error('Applying call sync failed:', err?.message || err);
        });
    });
};

// The callee declines (or auto-declines because they are busy). `socket` is
// the declining device's socket, or null when the decline came over HTTP
// from a push notification's Decline button.
async function rejectCallAs(io, me, { to, channelName, reason, pushToken } = {}, isAudioHint, socket = null) {
    if (!to) return;
    const call = findCall(channelName, me, to);
    if (!call && isOthersCall(channelName, me)) return;
    // A duplicate push/socket delivery can make one of the callee's
    // devices send reject after another device answered. Never
    // invalidate an accepted call.
    if (call && call.accepted) return;
    // Late duplicate: the call was already declined, cancelled or timed out
    // and the caller was told.
    if (!call && wasFinished(channelName)) return;
    // They were calling each other: "busy" is only this device's own call to
    // the caller, which startCall already closed in favour of this one.
    if (call && call.crossed && reason === 'busy') return;
    const isAudio = call ? call.isAudio : isAudioHint;
    const type = callTypeOf(isAudio);
    if (call) removeCall(call.channelName);
    const channel = channelName || call?.channelName;
    const payload = { to, connectId: me, channelName: channel };
    io.to(String(to)).emit(`${type}-call-rejected`, {
        ...payload,
        reason: reason === 'busy' ? 'busy' : 'declined',
    });
    // Stop ringing on the callee's other devices (web tab + phone). A decline
    // from a push has no socket, so every device of the callee is told.
    (socket ? socket.to(me) : io.to(me)).emit(`${type}-call-cancelled`, {
        ...payload, connectId: String(to), reason: 'rejected_elsewhere',
    });
    if (reason !== 'busy') {
        stopRingingElsewhere(me, String(to), isAudio, channel, 'declined', pushToken, call?.callerInfo?.fullName);
    } else if (call) {
        // Nobody declined: that device is in another call. It is a missed call
        // for them, which also stops their closed phones.
        sendMissedCallPush(me, call.callerId, isAudio, call.channelName);
    }
    if (call) {
        await logCallMessage(io, { callerId: call.callerId, calleeId: call.calleeId, isAudio, callEvent: 'missed', call });
    } else if (channel) {
        publishCallSync(io, { type: 'finished', channelName: String(channel), by: me, reason: 'declined' });
    }
}

module.exports = function callingSocket(io, socket, profileId, onlineUsers) {
    const me = String(profileId);
    listenForCallSync(io);

    // I called someone whose call to me is already ringing (`theirs`): close my
    // call on this device and ring theirs here instead. `crossed` tells the
    // device that both people want this very call, so it can answer by itself;
    // it is left out when one calls with video and the other without.
    const joinCrossedCall = (theirs, myChannel, isAudio) => {
        theirs.crossed = true;
        finishedCalls.set(myChannel, Date.now());
        socket.emit(`${callTypeOf(isAudio)}-call-cancelled`, {
            to: me, connectId: theirs.callerId, channelName: myChannel, reason: 'crossed',
        });
        setTimeout(() => {
            if (activeCalls.get(theirs.channelName) !== theirs || theirs.accepted) return;
            socket.emit(`incoming-${callTypeOf(theirs.isAudio)}-call`, {
                from: theirs.callerId,
                channelName: theirs.channelName,
                isAudio: theirs.isAudio,
                callerName: theirs.callerInfo?.fullName || 'Someone',
                callerProfilePic: theirs.callerInfo?.profilePic || '',
                ...(theirs.isAudio === isAudio ? { crossed: true } : {}),
            });
        }, CROSSED_RING_DELAY_MS);
    };

    const startCall = async ({ to, channelName } = {}, isAudio) => {
        const type = callTypeOf(isAudio);
        if (!to || !channelName) {
            console.warn(`${type}-call: Missing to or channelName`, { to, channelName });
            return;
        }
        const calleeId = String(to);
        if (calleeId === me) return;
        pruneStaleCalls();

        // A re-sent start for the same channel replaces the old record, but
        // never someone else's call that uses this channel name.
        const previous = activeCalls.get(String(channelName));
        if (previous && previous.callerId !== me) return;
        removeCall(String(channelName));

        for (const other of Array.from(activeCalls.values())) {
            if (other.accepted) continue;
            // The person I am calling is calling me at this very moment. Each
            // side used to be told the other is "on another call", and both
            // calls died. Theirs came first: mine closes and theirs rings here.
            if (other.callerId === calleeId && other.calleeId === me) {
                joinCrossedCall(other, String(channelName), !!isAudio);
                return;
            }
            // My own earlier call to them still rings: this device was closed
            // or reloaded while calling and calls again. The new call takes
            // its place, or it would find them busy with my old one.
            if (other.callerId === me && other.calleeId === calleeId) {
                removeCall(other.channelName);
                const closed = { channelName: other.channelName, reason: 'replaced' };
                const event = `${callTypeOf(other.isAudio)}-call-cancelled`;
                io.to(calleeId).emit(event, { ...closed, to: calleeId, connectId: me });
                socket.to(me).emit(event, { ...closed, to: me, connectId: calleeId });
            }
        }

        // The person being called is already on another call: tell the caller
        // straight away ("On another call") instead of ringing for a minute,
        // and leave the callee a missed-call entry, like WhatsApp does.
        if (findBusyCall(io, calleeId, channelName)) {
            finishedCalls.set(String(channelName), Date.now());
            socket.emit(`${type}-call-rejected`, {
                to: calleeId, connectId: calleeId, channelName: String(channelName), reason: 'busy',
            });
            await sendMissedCallPush(calleeId, me, !!isAudio, String(channelName));
            await logCallMessage(io, { callerId: me, calleeId, isAudio: !!isAudio, callEvent: 'missed' });
            return;
        }

        // Register the call BEFORE any await. The caller's cancel can arrive
        // while the profile lookup below is pending (instant hang-up); it must
        // find this record, otherwise the callee is rung afterwards and keeps
        // ringing until the timeout.
        const call = {
            channelName: String(channelName),
            callerId: me,
            calleeId,
            callerSocketId: socket.id,
            isAudio: !!isAudio,
            accepted: false,
            answeredSocketId: null,
            createdAt: Date.now(),
            acceptedAt: null,
            timer: null,
            logged: false,
            callerInfo: null,
            calleeInfo: null,
        };
        activeCalls.set(call.channelName, call);
        // Older clients reuse `${caller}-${callee}` as the channel for every
        // call between a pair, so a new call must clear the previous call's
        // marker. (Current clients add a per-call suffix.)
        finishedCalls.delete(call.channelName);
        // Cancelled (or replaced) while we were awaiting.
        const isStillRinging = () => activeCalls.get(call.channelName) === call && !call.accepted;

        // Both profiles are looked up once, here, so answering the call can
        // relay "call-accepted" instantly instead of waiting on the database.
        const [myProfileData, calleeProfileData, blocks] = await Promise.all([
            findCallProfile(me).catch(() => null),
            findCallProfile(calleeId).catch(() => null),
            // A failed lookup must never stop a call.
            prisma.block.count({
                where: {
                    OR: [
                        { profile: me, blocked: calleeId },
                        { profile: calleeId, blocked: me },
                    ],
                },
            }).catch(() => 0),
        ]);
        call.callerInfo = { fullName: myProfileData?.fullName, profilePic: myProfileData?.profilePic };
        call.calleeInfo = { fullName: calleeProfileData?.fullName, profilePic: calleeProfileData?.profilePic };
        if (!isStillRinging()) return;
        // One of them blocked the other: nobody is rung, and the caller sees
        // an ordinary declined call.
        if (blocks > 0) {
            removeCall(call.channelName);
            finishedCalls.set(call.channelName, Date.now());
            socket.emit(`${type}-call-rejected`, {
                to: calleeId, connectId: calleeId, channelName: call.channelName, reason: 'declined',
            });
            return;
        }
        const callerName = myProfileData?.fullName || 'Someone';
        const callerProfilePic = myProfileData?.profilePic || '';

        // No connected device → the callee can only be reached by push.
        // Callee devices that do receive the call reply "Ringing...".
        if (!roomHasSockets(io, calleeId)) {
            socket.emit('updated-call-status', {
                from: calleeId, status: 'Calling...', channelName: call.channelName,
            });
        }

        io.to(calleeId).emit(`incoming-${type}-call`, {
            from: me,
            channelName: call.channelName,
            isAudio: !!isAudio,
            callerName,
            callerProfilePic,
        });

        // Unanswered → missed call. Tell both sides so neither keeps ringing.
        call.timer = setTimeout(async () => {
            const current = activeCalls.get(call.channelName);
            if (current !== call || call.accepted) return;
            removeCall(call.channelName);
            io.to(me).emit('call-not-accepted', { to: calleeId, channelName: call.channelName, isAudio: !!isAudio });
            io.to(calleeId).emit(`${type}-call-cancelled`, {
                to: calleeId, connectId: me, channelName: call.channelName, reason: 'timeout',
            });
            await sendMissedCallPush(calleeId, me, !!isAudio, call.channelName);
            await logCallMessage(io, { callerId: me, calleeId, isAudio: !!isAudio, callEvent: 'missed', call });
        }, RING_TIMEOUT_MS);

        // Visible notification + data (Expo / FCM; data-only is often silent
        // on iOS) and, for iOS Home Screen / PWA (no FCM), Web Push: sent at
        // the same time, so no device rings late because another push was
        // still being sent.
        await Promise.all([
            sendPushToProfile(calleeId, {
                title: isAudio ? 'Incoming audio call' : 'Incoming video call',
                body: `${callerName} is calling`,
                channelId: 'incoming_calls_v3',
                data: {
                    type: 'incoming_call',
                    isAudio: isAudio ? 'true' : 'false',
                    callerId: me,
                    callerName: myProfileData?.fullName || '',
                    callerProfilePic,
                    channelName: call.channelName,
                }
            }).catch(() => {}),
            sendIncomingCallWebPush(calleeId, {
                isAudio: !!isAudio,
                callerId: me,
                callerName,
                callerProfilePic,
                channelName: call.channelName,
            }).catch(() => {}),
        ]);
    };

    socket.on('video-call', (data) => startCall(data, false));
    socket.on('audio-call', (data) => startCall(data, true));

    // Caller hangs up before the callee answered.
    const cancelCall = async ({ to, channelName } = {}, isAudioHint) => {
        if (!to) return;
        const call = findCall(channelName, me, to);
        if (!call && isOthersCall(channelName, me)) return;
        if (call && call.accepted) {
            // Already answered: treat as a normal hang-up.
            return endCall({ to, channelName: call.channelName }, call.isAudio);
        }
        // Late duplicate for a call that already ended; the callee was told.
        if (!call && wasFinished(channelName)) return;
        const isAudio = call ? call.isAudio : isAudioHint;
        const type = callTypeOf(isAudio);
        if (call) removeCall(call.channelName);
        const channel = channelName || call?.channelName;
        io.to(String(to)).emit(`${type}-call-cancelled`, {
            to, connectId: me, channelName: channel,
        });
        if (!call) {
            if (channel) publishCallSync(io, { type: 'finished', channelName: String(channel), by: me, reason: 'cancelled' });
            return;
        }
        if (call.callerId === me) {
            await sendMissedCallPush(call.calleeId, me, isAudio, call.channelName);
            await logCallMessage(io, { callerId: me, calleeId: call.calleeId, isAudio, callEvent: 'missed', call });
        }
    };
    socket.on('video-call-cancel', (data) => cancelCall(data, false));
    socket.on('audio-call-cancel', (data) => cancelCall(data, true));

    const rejectCall = (data, isAudioHint) => rejectCallAs(io, me, data, isAudioHint, socket);
    socket.on('video-call-reject', (data) => rejectCall(data, false));
    socket.on('audio-call-reject', (data) => rejectCall(data, true));

    // Either participant hangs up.
    const endCall = async ({ to, channelName } = {}, isAudioHint) => {
        if (!to) return;
        const connectId = String(to);
        const call = findCall(channelName, me, connectId);
        if (!call && isOthersCall(channelName, me)) return;
        // Late duplicate for a call that was already cancelled/ended/timed out
        // (both apps send an end when they see the other side leave).
        if (!call && wasFinished(channelName)) return;
        const isAudio = call ? call.isAudio : isAudioHint;
        const type = callTypeOf(isAudio);
        const accepted = !!call?.accepted;
        if (call) removeCall(call.channelName);
        const channel = channelName || call?.channelName;

        io.to(connectId).emit(`${type}-call-ended`, {
            from: me,
            channelName: channel,
        });
        if (!call) {
            // This server has no record of the call: another server holds it
            // (it closes and logs the call), or this one restarted mid-call.
            // Who called whom is unknown here, so no missed-call push or log.
            if (channel) publishCallSync(io, { type: 'finished', channelName: String(channel), by: me, reason: 'ended' });
            return;
        }

        if (!accepted) {
            // Stop the callee ringing on every device and tell them they missed it.
            if (call.callerId === me) {
                io.to(call.calleeId).emit(`${type}-call-cancelled`, {
                    to: call.calleeId, connectId: me, channelName: call.channelName,
                });
            }
            await sendMissedCallPush(call.calleeId, call.callerId, isAudio, call.channelName);
        }
        const duration = accepted && call.acceptedAt
            ? Math.round((Date.now() - call.acceptedAt) / 1000)
            : undefined;
        await logCallMessage(io, {
            callerId: call.callerId, calleeId: call.calleeId, isAudio, callEvent: accepted ? 'ended' : 'missed', duration, call,
        });
    };
    socket.on('video-call-end', (data) => endCall(data, false));
    socket.on('audio-call-end', (data) => endCall(data, true));

    socket.on('answer-call', async ({ to, channelName, isAudio: isAudioHint = false, pushToken } = {}) => {
        try {
            if (!to) return;
            const callerId = String(to);
            const call = findCall(channelName, me, callerId);
            // Only the callee answers, and only the call it was rung for.
            if (call ? call.calleeId !== me || call.callerId !== callerId : isOthersCall(channelName, me)) return;
            const isAudio = call ? call.isAudio : !!isAudioHint;
            const type = callTypeOf(isAudio);
            const channel = channelName || call?.channelName;

            if (!call && wasFinished(channel)) {
                // The caller hung up (or the call timed out / was declined on
                // another device) before this answer arrived. Close this
                // device's call screen instead of leaving it in an empty call.
                socket.emit(`${type}-call-cancelled`, {
                    to: me, connectId: callerId, channelName: channel, reason: 'ended',
                });
                return;
            }

            if (call) {
                const answeredElsewhere =
                    call.accepted &&
                    call.answeredSocketId &&
                    call.answeredSocketId !== socket.id &&
                    io.sockets.sockets.has(call.answeredSocketId);
                if (answeredElsewhere) {
                    // Another of my devices already answered — close this one.
                    socket.emit(`${type}-call-cancelled`, {
                        to: me, connectId: callerId, channelName: channel, reason: 'answered_elsewhere',
                    });
                    return;
                }
                call.accepted = true;
                call.answeredSocketId = socket.id;
                call.acceptedAt = call.acceptedAt || Date.now();
                clearCallTimer(call);
            } else if (channel) {
                publishCallSync(io, { type: 'answered', channelName: String(channel), by: me, isAudio });
            }

            // Profiles cached when the call started; look them up only when
            // the call record (or its lookup) is missing, e.g. the server
            // restarted mid-ring or the callee answered instantly.
            const [calleeProfileData, callerProfileData] = call?.calleeInfo && call?.callerInfo
                ? [call.calleeInfo, call.callerInfo]
                : await Promise.all([
                    findCallProfile(me).catch(() => null),
                    findCallProfile(callerId).catch(() => null),
                ]);

            // Every device of the caller hears it: the socket that placed the
            // call may have reconnected (new id), and its old id can look
            // connected until the server notices it is gone. Clients only join
            // when the channel is the call they are placing, so idle devices
            // (e.g. a web tab while calling from the phone) stay out.
            io.to(callerId).emit('call-accepted', {
                channelName: channel,
                isAudio,
                callerName: calleeProfileData?.fullName,
                callerProfilePic: calleeProfileData?.profilePic,
                callerId: me,
            });

            // Echo to the answering device so it can open the call UI with caller info
            socket.emit('call-accepted', {
                channelName: channel,
                isAudio,
                callerName: callerProfileData?.fullName,
                callerProfilePic: callerProfileData?.profilePic,
                callerId,
            });

            // Stop ringing on my other devices.
            socket.to(me).emit(`${type}-call-cancelled`, {
                to: me, connectId: callerId, channelName: channel, reason: 'answered_elsewhere',
            });
            stopRingingElsewhere(me, callerId, isAudio, channel, 'answered', pushToken, callerProfileData?.fullName);
        } catch (err) {
            console.error('Error handling answer-call:', err, { to, channelName });
        }
    });

    const relayCallStatus = async ({ to, status, channelName } = {}) => {
        if (!to) return;
        io.to(String(to)).emit('updated-call-status', {
            from: me,
            status: status || '',
            ...(channelName ? { channelName: String(channelName) } : {}),
        });
    };
    // Clients emit `update-call-status`; keep legacy alias too
    socket.on('update-call-status', relayCallStatus);
    socket.on('call-status-update', relayCallStatus);

    // The caller's device went away (tab closed, app killed, network lost)
    // while the call was still ringing. Give it a moment to reconnect, then
    // stop the callee ringing on every device and leave a missed call.
    socket.on('disconnect', () => {
        for (const call of activeCalls.values()) {
            if (call.accepted || call.callerSocketId !== socket.id) continue;
            const channelName = call.channelName;
            setTimeout(async () => {
                const current = activeCalls.get(channelName);
                if (current !== call || call.accepted) return;
                if (roomHasSockets(io, call.callerId)) return;
                removeCall(channelName);
                const type = callTypeOf(call.isAudio);
                io.to(call.calleeId).emit(`${type}-call-cancelled`, {
                    to: call.calleeId, connectId: call.callerId, channelName, reason: 'caller_disconnected',
                });
                await sendMissedCallPush(call.calleeId, call.callerId, call.isAudio, channelName);
                await logCallMessage(io, {
                    callerId: call.callerId, calleeId: call.calleeId, isAudio: call.isAudio, callEvent: 'missed', call,
                });
            }, CALLER_DISCONNECT_GRACE_MS);
        }
    });

    // Captions are opt-in and scoped to the active call channel. Never relay
    // arbitrary text or audio; the authenticated socket identity is the sender.
    // Registered once per socket (it used to be re-registered on every answer).
    socket.on('call-transcript', (payload) => {
        const { to, channelName, text, isFinal = false } = payload || {};
        const target = String(to || '');
        const channel = String(channelName || '');
        const transcript = String(text || '').trim().slice(0, 500);
        if (!target || !channel || !transcript) return;
        io.to(target).emit('call-transcript', {
            senderId: me,
            channelName: channel,
            text: transcript,
            isFinal: Boolean(isFinal),
        });
    });

    // Call recording consent and the "Recording" badge (sockets/callRecording.js).
    registerCallRecording(io, socket, me, {
        findCall: (channelName, profile, other) => (channelName ? findCall(channelName, profile, other) : null),
        isLive: (call) => activeCalls.get(call.channelName) === call,
        listCalls: () => Array.from(activeCalls.values()),
    });

    // Video filter the sender applied to its own camera, shown on the other
    // side ({ to, filter } -> `apply-video-filter` { friendId, filter }). Only
    // relayed to the other participant of a call the sender is in.
    socket.on('filter-video', (payload) => {
        const { to, channelName, filter } = payload || {};
        const target = String(to || '');
        if (!target || typeof filter !== 'string' || filter.length > 64) return;
        const call = findCall(channelName, me, target);
        if (!call || (call.callerId === me ? call.calleeId : call.callerId) !== target) return;
        io.to(target).emit('apply-video-filter', { friendId: me, filter });
    });
};

// Decline pressed on an incoming-call push (app in the background, often no
// socket): same as the socket `*-call-reject`, so the call record is closed,
// the callee's other devices stop ringing and the missed call is logged.
module.exports.rejectCallFromPush = (io, calleeId, { callerId, channelName, pushToken }, isAudio) =>
    rejectCallAs(io, String(calleeId), { to: String(callerId), channelName, pushToken }, !!isAudio, null);

// Exposed for tests.
module.exports.applyCallSync = applyCallSync;

/**
 * Where a call stands for one of its two people: 'ringing', 'accepted',
 * 'finished' (ended within the last ten minutes) or 'unknown' (not a call of this
 * server, or not theirs). An iPhone that started ringing from an Apple call
 * push asks this: it may have missed the caller hanging up.
 */
module.exports.callState = (channelName, profileId) => {
    const call = channelName ? activeCalls.get(String(channelName)) : null;
    if (call) {
        if (!isParticipant(call, profileId)) return 'unknown';
        return call.accepted ? 'accepted' : 'ringing';
    }
    return wasFinished(channelName) ? 'finished' : 'unknown';
};
