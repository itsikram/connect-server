// Call recording consent, on the calling socket (see callingSocket.js).
//
// Recordings are made and kept on the recorder's own device; the server only
// carries the question, the answer and the "recording" badge, and checks that
// whoever sends one of these events really is in that call (an accepted call
// this server holds, between the sender and `to`). Calls are one to one.
//
// Client -> server
//   call-record-request { to, channelName, kind: 'audio'|'video' }
//   call-record-cancel  { to, channelName, requestId }        the asker gives up
//   call-record-answer  { to, channelName, requestId, allow } the other side
//   call-record-state   { to, channelName, requestId, state: 'started'|'stopped' }
//   call-record-sync    { to, channelName }                   after a reconnect
//
// Server -> client
//   call-record-asked     { to, channelName, requestId, kind }        to the asker
//   call-record-request   { from, channelName, requestId, kind, name } to the other side
//   call-record-response  { from, channelName, requestId, allowed, reason } to the asker
//   call-record-cancelled { from, channelName, requestId, reason }    the prompt goes away
//   call-record-state     { from, channelName, state, kind, by }       both badges
//
// Only one recording per call at a time, and every start needs a fresh Allow.
// "Always decline" (utils/callRecordingPrefs) is answered here, without asking.
const { getRecordingMode } = require('../utils/callRecordingPrefs');

const crypto = require('crypto');

const ASK_TIMEOUT_MS = Number(process.env.CALL_RECORD_ASK_TIMEOUT_MS) || 40000;
// Allowed but the recorder never said it started.
const START_TIMEOUT_MS = Number(process.env.CALL_RECORD_START_TIMEOUT_MS) || 60000;
// The recorder's socket went away while recording: its app stops recording
// itself after 10 s without the server; after this the other side's badge goes.
const RECORDER_GONE_GRACE_MS = Number(process.env.CALL_RECORD_GONE_GRACE_MS) || 20000;
const MIN_ASK_GAP_MS = Number(process.env.CALL_RECORD_MIN_GAP_MS) || 4000;
const MAX_ASKS_PER_CALL = 6;

const kindOf = (value) => (value === 'video' ? 'video' : 'audio');
const otherOf = (call, me) => (call.callerId === me ? call.calleeId : call.callerId);
const nameOf = (call, profileId) =>
    (call.callerId === profileId ? call.callerInfo?.fullName : call.calleeInfo?.fullName) || '';

const clearTimer = (rec) => {
    if (rec?.timer) {
        clearTimeout(rec.timer);
        rec.timer = null;
    }
};

/** Stops every timer of the call's recording (the call is being removed). */
function clearCallRecording(call) {
    if (!call) return;
    clearTimer(call.recording);
    call.recording = null;
}

/**
 * @param helpers.findCall  (channelName, me, other) -> the call record or null
 * @param helpers.isLive    (call) -> still the call the server holds
 * @param helpers.listCalls () -> every call record the server holds
 */
function registerCallRecording(io, socket, profileId, { findCall, isLive, listCalls }) {
    const me = String(profileId);

    // The accepted call `channelName` between me and `to`, or null.
    const callWith = (to, channelName) => {
        const other = String(to || '');
        const channel = String(channelName || '');
        if (!other || !channel || other === me) return null;
        const call = findCall(channel, me, other);
        if (!call || !call.accepted || otherOf(call, me) !== other) return null;
        return call;
    };

    const respond = (target, payload) => io.to(String(target)).emit('call-record-response', payload);

    const endRecording = (call, rec, reason) => {
        if (call.recording !== rec) return;
        clearTimer(rec);
        call.recording = null;
        if (rec.state === 'on') {
            const payload = {
                from: rec.by, channelName: call.channelName, state: 'stopped', kind: rec.kind, by: rec.by, reason,
            };
            io.to(otherOf(call, rec.by)).emit('call-record-state', payload);
            io.to(rec.by).emit('call-record-state', payload);
        }
    };

    socket.on('call-record-request', async ({ to, channelName, kind } = {}) => {
        const call = callWith(to, channelName);
        if (!call) {
            socket.emit('call-record-response', {
                from: String(to || ''), channelName: String(channelName || ''), requestId: null,
                allowed: false, reason: 'no-call',
            });
            return;
        }
        const other = otherOf(call, me);
        const deny = (reason) => socket.emit('call-record-response', {
            from: other, channelName: call.channelName, requestId: null, allowed: false, reason,
        });
        const now = Date.now();
        const rec = call.recording;
        if (rec && rec.state === 'on') return deny(rec.by === me ? 'already-recording' : 'other-recording');
        if (rec && rec.by !== me) return deny('other-asking');
        call.recordAsks = call.recordAsks || {};
        const asks = call.recordAsks[me] || { count: 0, last: 0 };
        if (asks.count >= MAX_ASKS_PER_CALL) return deny('too-many');
        if (now - asks.last < MIN_ASK_GAP_MS && !(rec && rec.by === me)) return deny('too-soon');

        // A repeated tap while my question is open keeps that question.
        if (rec && rec.by === me && rec.state === 'asking') {
            socket.emit('call-record-asked', {
                to: other, channelName: call.channelName, requestId: rec.requestId, kind: rec.kind,
            });
            return;
        }
        call.recordAsks[me] = { count: asks.count + 1, last: now };

        const requestId = crypto.randomBytes(8).toString('hex');
        const next = {
            state: 'asking', by: me, requestId, kind: kindOf(kind), askedAt: now, socketId: socket.id, timer: null,
        };
        clearTimer(rec);
        call.recording = next;

        const mode = await getRecordingMode(other);
        if (call.recording !== next || !isLive(call)) return;
        if (mode === 'decline') {
            call.recording = null;
            respond(me, { from: other, channelName: call.channelName, requestId, allowed: false, reason: 'auto-declined' });
            return;
        }
        next.timer = setTimeout(() => {
            if (call.recording !== next || next.state !== 'asking') return;
            call.recording = null;
            respond(me, { from: other, channelName: call.channelName, requestId, allowed: false, reason: 'timeout' });
            io.to(other).emit('call-record-cancelled', {
                from: me, channelName: call.channelName, requestId, reason: 'timeout',
            });
        }, ASK_TIMEOUT_MS);

        socket.emit('call-record-asked', { to: other, channelName: call.channelName, requestId, kind: next.kind });
        io.to(other).emit('call-record-request', {
            from: me, channelName: call.channelName, requestId, kind: next.kind, name: nameOf(call, me),
        });
    });

    socket.on('call-record-cancel', ({ to, channelName, requestId } = {}) => {
        const call = callWith(to, channelName);
        const rec = call?.recording;
        if (!rec || rec.by !== me || rec.requestId !== String(requestId || '')) return;
        if (rec.state === 'on') return; // stopping is call-record-state
        clearTimer(rec);
        call.recording = null;
        io.to(otherOf(call, me)).emit('call-record-cancelled', {
            from: me, channelName: call.channelName, requestId: rec.requestId, reason: 'cancelled',
        });
    });

    socket.on('call-record-answer', ({ to, channelName, requestId, allow } = {}) => {
        const call = callWith(to, channelName);
        const rec = call?.recording;
        // Only the person who was asked answers, and only the question still open.
        if (!rec || rec.state !== 'asking' || rec.by !== String(to) || rec.requestId !== String(requestId || '')) {
            return;
        }
        clearTimer(rec);
        // My other devices close the same question.
        socket.to(me).emit('call-record-cancelled', {
            from: rec.by, channelName: call.channelName, requestId: rec.requestId, reason: 'answered_elsewhere',
        });
        if (allow !== true) {
            call.recording = null;
            respond(rec.by, { from: me, channelName: call.channelName, requestId: rec.requestId, allowed: false, reason: 'declined' });
            return;
        }
        rec.state = 'allowed';
        rec.allowedAt = Date.now();
        rec.timer = setTimeout(() => {
            if (call.recording === rec && rec.state === 'allowed') call.recording = null;
        }, START_TIMEOUT_MS);
        respond(rec.by, { from: me, channelName: call.channelName, requestId: rec.requestId, allowed: true, reason: 'allowed' });
    });

    socket.on('call-record-state', ({ to, channelName, requestId, state } = {}) => {
        const call = callWith(to, channelName);
        const rec = call?.recording;
        if (!rec || rec.by !== me || rec.requestId !== String(requestId || '')) return;
        if (state === 'started') {
            if (rec.state !== 'allowed' && rec.state !== 'on') return;
            const resumed = rec.state === 'on';
            clearTimer(rec);
            rec.state = 'on';
            rec.socketId = socket.id;
            rec.startedAt = rec.startedAt || Date.now();
            if (resumed) return; // my socket came back; the badge never went
            const payload = {
                from: me, channelName: call.channelName, state: 'started', kind: rec.kind, by: me,
            };
            io.to(otherOf(call, me)).emit('call-record-state', payload);
            return;
        }
        if (state === 'stopped') endRecording(call, rec, 'stopped');
    });

    socket.on('call-record-sync', ({ to, channelName } = {}) => {
        const call = callWith(to, channelName);
        if (!call) return;
        const rec = call.recording;
        const on = !!rec && rec.state === 'on';
        socket.emit('call-record-state', {
            from: on ? rec.by : '',
            channelName: call.channelName,
            state: on ? 'started' : 'stopped',
            kind: on ? rec.kind : undefined,
            by: on ? rec.by : '',
            sync: true,
        });
        // An open question to me that this device missed while offline.
        if (rec && rec.state === 'asking' && rec.by !== me) {
            socket.emit('call-record-request', {
                from: rec.by, channelName: call.channelName, requestId: rec.requestId, kind: rec.kind,
                name: nameOf(call, rec.by),
            });
        }
    });

    socket.on('disconnect', () => {
        // Calls this socket is recording: wait for it to come back
        // (call-record-state 'started' again from the new socket).
        for (const call of listCalls()) {
            const rec = call.recording;
            if (!rec || rec.by !== me || rec.socketId !== socket.id) continue;
            if (rec.state === 'asking') {
                // The asker is gone: the question ends with the usual timeout.
                continue;
            }
            if (rec.state !== 'on') continue;
            clearTimer(rec);
            rec.timer = setTimeout(() => {
                if (call.recording !== rec || rec.socketId !== socket.id) return;
                endRecording(call, rec, 'recorder-offline');
            }, RECORDER_GONE_GRACE_MS);
        }
    });
}

module.exports = { registerCallRecording, clearCallRecording };
