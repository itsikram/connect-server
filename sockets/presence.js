// server/sockets/presence.js
//
// Realtime online/offline status. The live sockets are the source of truth:
// a profile is online while at least one of its sockets (web tab, phone,
// Expo web...) is connected and not "away" (app in background). Changes are
// broadcast immediately to the `presence:<profileId>` room, which every
// connect of that profile (and anyone who subscribed, e.g. an open chat)
// joins, and mirrored to Profile.isActive / lastActive so HTTP endpoints and
// sibling servers agree. Only signed-in sockets take part, and two people with
// a block between them are offline for each other.
//
// Client -> server:
//   presence:subscribe  { profileIds: [], connects?: true } -> ack/emit presence_snapshot
//   presence:away       (app backgrounded / tab hidden for long)
//   presence:active     (app foregrounded / tab visible)
//   presence:focus      { focused } (app in foreground / tab visible and
//                       focused; while any socket is focused, pushes are
//                       skipped, see isProfileFocused)
// Server -> client:
//   presence_update     { profileId, isActive, lastSeen }
//   presence_snapshot   { statuses: { [profileId]: { isActive, lastSeen } } }
//   connect_online / connect_offline { profileId }   (legacy)

const { prisma, isValidId } = require('../utils/db');
const { isMySQLReady } = require('../config/prisma');
const { blockedAround } = require('../utils/blocks');
const { createLimit } = require('../utils/limits');

// A dropped transport (tab closed, page reload, network blip) waits this long
// before going offline so reloads / quick reconnects don't flicker.
const DISCONNECT_GRACE_MS = 3000;
// An app that goes to the background is shown offline a moment later, so
// switching back and forth is not news for all connects each time.
const AWAY_GRACE_MS = 1000;
// Online profiles refresh lastActive this often; a DB "isActive" older than
// DB_STALE_MS is ignored (covers a server that died without cleanup).
const HEARTBEAT_MS = 60 * 1000;
const DB_STALE_MS = 3 * 60 * 1000;
const MAX_SUBSCRIBE_IDS = 500;
// People one socket watches: all connects and everybody seen on its screens
// since it connected, a few hundred on a busy day.
const MAX_WATCHED = 2000;
// The website asks once for everything a page shows.
const maySubscribe = createLimit({ windowMs: 10 * 1000, max: 100 });

const room = (profileId) => `presence:${profileId}`;

// profileId -> Map<socketId, { away: boolean, focused: boolean }>
const localSockets = new Map();
// profileId -> last state we published (true/false)
const published = new Map();
// profileId -> lastSeen Date (set when going offline)
const lastSeenAt = new Map();
// profileId -> pending offline timer
const offlineTimers = new Map();

let ioRef = null;

const isLocallyOnline = (profileId) => {
    const sockets = localSockets.get(String(profileId));
    if (!sockets) return false;
    for (const state of sockets.values()) {
        if (!state.away) return true;
    }
    return false;
};

// True while the user is looking at the app on some device/tab connected to
// this server. Sockets that never report focus (older clients) count as not
// focused, so they keep getting pushes.
const isProfileFocused = (profileId) => {
    const sockets = profileId ? localSockets.get(String(profileId)) : null;
    if (!sockets) return false;
    for (const state of sockets.values()) {
        if (state.focused && !state.away) return true;
    }
    return false;
};

const isDbProfileOnline = (profile) => {
    if (!profile || !profile.isActive) return false;
    const lastActive = profile.lastActive ? new Date(profile.lastActive).getTime() : 0;
    return Boolean(lastActive && Date.now() - lastActive < DB_STALE_MS);
};

// Status for a profile row ({ id, isActive, lastActive }) preferring what
// this server knows from live sockets.
const statusFromProfile = (profile) => {
    const id = String(profile?.id || profile?._id || '');
    if (id && localSockets.has(id)) {
        const online = isLocallyOnline(id);
        return {
            isActive: online,
            lastSeen: online ? new Date() : (lastSeenAt.get(id) || profile.lastActive || null),
        };
    }
    if (id && published.get(id) === false && lastSeenAt.has(id)) {
        // Went offline here moments ago; DB write may still be in flight.
        return { isActive: false, lastSeen: lastSeenAt.get(id) };
    }
    return {
        isActive: isDbProfileOnline(profile),
        lastSeen: profile?.lastActive || null,
    };
};

async function connectIdsOf(profileId) {
    if (!isValidId(profileId) || !isMySQLReady()) return [];
    const rows = await prisma.profileConnect.findMany({
        where: { profile: String(profileId) },
        select: { connect: true },
    });
    return rows.map((row) => String(row.connect));
}

/** People with a block between them and `viewer`, whoever blocked whom. */
const hiddenFrom = async (viewer) => new Set(await blockedAround(viewer));

/** Statuses by profile id; the `hidden` ones are offline. */
async function getStatuses(profileIds, hidden = new Set()) {
    const ids = [...new Set((profileIds || []).map(String).filter((id) => isValidId(id)))];
    const statuses = {};
    if (!ids.length) return statuses;
    let rows = [];
    if (isMySQLReady()) {
        try {
            rows = await prisma.profile.findMany({
                where: { id: { in: ids } },
                select: { id: true, isActive: true, lastActive: true },
            });
        } catch (err) {
            console.error('[presence] status lookup failed:', err.message);
        }
    }
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    ids.forEach((id) => {
        statuses[id] = hidden.has(id)
            ? { isActive: false, lastSeen: null }
            : statusFromProfile(byId.get(id) || { id, isActive: false, lastActive: null });
    });
    return statuses;
}

/** The status of one person as `viewer` sees it. */
const getStatusFor = async (viewer, profileId) =>
    (await getStatuses([profileId], await hiddenFrom(viewer)))[profileId];

const writeDb = (profileId, isActive) => {
    if (!isMySQLReady() || !isValidId(profileId)) return;
    prisma.profile
        .updateMany({
            where: { id: String(profileId) },
            data: { isActive, lastActive: new Date() },
        })
        .catch((err) => console.error('[presence] db write failed:', err.message));
    if (isActive) {
        prisma.user
            .updateMany({ where: { profile: String(profileId) }, data: { lastLogin: Date.now() } })
            .catch(() => {});
    }
};

const ASK_AGAIN_MS = 3000;
const broadcast = async (profileId, again = true) => {
    if (!ioRef) return;
    const id = String(profileId);
    let blocked;
    try {
        blocked = await blockedAround(id);
    } catch (err) {
        console.error('[presence] change not sent, blocks unknown:', err.message);
        if (again) setTimeout(() => broadcast(id, false), ASK_AGAIN_MS).unref();
        return;
    }
    // The state of now: it may have changed again while the blocks were read.
    const isActive = published.get(id) === true;
    const lastSeen = isActive ? new Date() : (lastSeenAt.get(id) || new Date());
    const payload = { profileId: id, isActive, lastSeen };
    // Asked here and not when somebody starts watching: a block can come later.
    const watchers = ioRef.to(room(id)).except(blocked);
    watchers.emit('presence_update', payload);
    watchers.emit(isActive ? 'connect_online' : 'connect_offline', { profileId: id });
    // The user's other devices/tabs, so a "you are online" indicator can sync.
    ioRef.to(id).emit('presence_update', payload);
};

const publish = (profileId, isActive) => {
    const id = String(profileId);
    if (published.get(id) === isActive) return;
    published.set(id, isActive);
    if (!isActive) lastSeenAt.set(id, new Date());
    console.info('[presence]', id, isActive ? 'online' : 'offline');
    writeDb(id, isActive);
    broadcast(id);
    if (!isActive && !localSockets.has(id)) {
        // Nothing left to track for this profile on this server.
        setTimeout(() => {
            if (!localSockets.has(id)) published.delete(id);
        }, DB_STALE_MS).unref?.();
    }
};

const cancelOffline = (profileId) => {
    const timer = offlineTimers.get(profileId);
    if (timer) {
        clearTimeout(timer);
        offlineTimers.delete(profileId);
    }
};

// Re-evaluate a profile after any socket change.
const reconcile = (profileId, { graceMs = 0 } = {}) => {
    const id = String(profileId);
    if (isLocallyOnline(id)) {
        cancelOffline(id);
        publish(id, true);
        return;
    }
    if (offlineTimers.has(id)) {
        if (graceMs > 0) return; // already counting down
        cancelOffline(id);
    }
    if (graceMs > 0) {
        offlineTimers.set(
            id,
            setTimeout(() => {
                offlineTimers.delete(id);
                if (!isLocallyOnline(id)) publish(id, false);
            }, graceMs),
        );
    } else {
        publish(id, false);
    }
};

function attachSocket(io, socket, profileId) {
    if (!profileId) return;
    ioRef = io;
    const id = String(profileId);
    // Everybody this socket watches, whoever was asked for last at the end.
    const watched = new Set();

    const watch = (profile) => {
        watched.delete(profile);
        watched.add(profile);
        socket.join(room(profile));
        if (watched.size <= MAX_WATCHED) return;
        const [oldest] = watched;
        watched.delete(oldest);
        socket.leave(room(oldest));
    };

    const subscribe = async (profileIds) => {
        const ids = [...new Set((Array.isArray(profileIds) ? profileIds : []).filter((one) => typeof one === 'string' && isValidId(one)))]
            .slice(0, MAX_SUBSCRIBE_IDS);
        if (!ids.length) return {};
        ids.forEach((one) => {
            if (one !== id) watch(one);
        });
        return getStatuses(ids, await hiddenFrom(id));
    };

    if (!localSockets.has(id)) localSockets.set(id, new Map());
    const initiallyAway = String(socket.handshake.query?.presence || socket.handshake.auth?.presence || '') === 'away';
    localSockets.get(id).set(socket.id, { away: initiallyAway, focused: false });
    // This socket learns about its own profile's changes too.
    socket.join(room(id));
    reconcile(id);

    // Watch every connect and send the current snapshot.
    connectIdsOf(id)
        .then(subscribe)
        .then((statuses) => {
            if (socket.connected) socket.emit('presence_snapshot', { statuses });
        })
        .catch((err) => console.error('[presence] initial snapshot failed:', err.message));

    const setAway = (away) => {
        const state = localSockets.get(id)?.get(socket.id);
        if (!state || state.away === away) return;
        state.away = away;
        reconcile(id, { graceMs: AWAY_GRACE_MS });
    };
    socket.on('presence:away', () => setAway(true));
    socket.on('presence:active', () => setAway(false));
    socket.on('presence:focus', (payload) => {
        const state = localSockets.get(id)?.get(socket.id);
        if (state) state.focused = payload === true || payload?.focused === true;
    });

    socket.on('presence:subscribe', async (payload, ack) => {
        try {
            if (!maySubscribe(id)) {
                if (typeof ack === 'function') ack({ statuses: {} });
                return;
            }
            let ids = Array.isArray(payload) ? payload : payload?.profileIds || [payload?.profileId];
            // { connects: true } also (re)watches all of this profile's connects.
            if (payload?.connects) ids = [...(ids || []), ...(await connectIdsOf(id))];
            const statuses = await subscribe(ids);
            if (typeof ack === 'function') ack({ statuses });
            else socket.emit('presence_snapshot', { statuses });
        } catch (err) {
            console.error('[presence] subscribe failed:', err.message);
            if (typeof ack === 'function') ack({ statuses: {} });
        }
    });

    socket.on('presence:unsubscribe', (payload) => {
        const ids = Array.isArray(payload) ? payload : payload?.profileIds;
        if (!Array.isArray(ids)) return;
        ids.forEach((pid) => {
            if (watched.delete(pid)) socket.leave(room(pid));
        });
    });

    socket.on('disconnect', (reason) => {
        const sockets = localSockets.get(id);
        if (sockets) {
            sockets.delete(socket.id);
            if (sockets.size === 0) localSockets.delete(id);
        }
        // An explicit client disconnect (logout) is final; a dropped
        // transport may just be a reload or network blip.
        const explicit = reason === 'client namespace disconnect' || reason === 'server namespace disconnect';
        reconcile(id, { graceMs: explicit ? 0 : DISCONNECT_GRACE_MS });
    });
}

// Keep lastActive fresh for everyone online here, so the DB view (used by
// HTTP endpoints and sibling servers) never goes stale.
const heartbeat = setInterval(() => {
    if (!isMySQLReady()) return;
    const ids = [...localSockets.keys()].filter((pid) => isLocallyOnline(pid) && isValidId(pid));
    for (let i = 0; i < ids.length; i += 500) {
        prisma.profile
            .updateMany({
                where: { id: { in: ids.slice(i, i + 500) } },
                data: { isActive: true, lastActive: new Date() },
            })
            .catch((err) => console.error('[presence] heartbeat failed:', err.message));
    }
}, HEARTBEAT_MS);
heartbeat.unref?.();

module.exports = {
    attachSocket,
    getStatuses,
    getStatusFor,
    statusFromProfile,
    isDbProfileOnline,
    isLocallyOnline,
    isProfileFocused,
};
