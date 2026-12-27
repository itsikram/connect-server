// People nearby: tells a person, once, that someone new on Connect is close.
//
// A signed-in app or website that has the feature on reports where it is
// while it is open ("here"). When two people who do not know each other are
// about RADIUS_M from each other, each is told about the other: the one who
// just reported gets the answer in the reply, the other over their socket
// ('nearby:person'). The client shows a popup and confirms it ("seen"); from
// then on that pair is never announced again.
//
// Who is "unknown": not a connect, no connect request either way, nobody
// blocked either way.
//
// Privacy, on purpose:
// - Both people must have turned "People nearby" on (utils/nearbyStore.js).
// - Positions are kept in this process's memory only and dropped after
//   FRESH_MS; nothing is written to the database or sent to anyone.
// - The other person only learns "nearby": no distance, no coordinates.
// - Every position is rounded to a field of the map of RADIUS_M before anything
//   is compared: "near" is the same field or one next to it. Whoever reports
//   made-up places around somebody learns the field and never the spot in it.
// - A position that is too rough (desktop browsers often only know the city)
//   is ignored rather than guessed from.
// - Someone who jumps across the map faster than a plane is making positions
//   up to look for people elsewhere; they see and trigger nothing for a while.
//   Leaving or switching off in between does not help.
// - A person is told about somebody at most once per COOLDOWN_MS and DAILY_MAX
//   times a day, and MAX_OFFERS times about the same one. It counts when the
//   server tells it, not when the client says that it showed the popup.
//
// The live API runs as one process, so memory is enough here. With several
// processes this map would have to move to a shared store.

const RADIUS_M = Number(process.env.NEARBY_RADIUS_M) || 300;
const FRESH_MS = Number(process.env.NEARBY_FRESH_MS) || 8 * 60 * 1000;
const MAX_ACCURACY_M = Number(process.env.NEARBY_MAX_ACCURACY_M) || 250;
const COOLDOWN_MS = Number(process.env.NEARBY_COOLDOWN_MS) || 5 * 60 * 1000;
const DAILY_MAX = Number(process.env.NEARBY_DAILY_MAX) || 10;
const MAX_OFFERS = 3; // a locked phone or a call can keep the popup from showing
const REMEMBER_OFFERS_MS = 7 * 24 * 60 * 60 * 1000;
const RELATIONS_TTL_MS = 60 * 1000;
const CARD_TTL_MS = 5 * 60 * 1000;
const MAX_SPEED_MPS = 100; // 360 km/h
const JUMP_MIN_M = 1000; // position noise is never a "jump"
const TRAIL_MS = 60 * 60 * 1000; // how long the last position counts for that
const SUSPECT_MS = 30 * 60 * 1000;
const MAX_NOTIFY = 25; // other people told about one arrival
const PRUNE_EVERY_MS = 60 * 1000;
const MAX_TRACKED = 50000;

const EARTH_M = 6371000;
const M_PER_DEG = 111320;
// A cell is at least one radius tall, so neighbours are in the 3 rows around.
const CELL_DEG = Math.max(0.005, (RADIUS_M / M_PER_DEG) * 1.01);
const LON_CELLS = Math.round(360 / CELL_DEG);

const rad = (deg) => (deg * Math.PI) / 180;

// Fields of RADIUS_M by RADIUS_M. Degrees of longitude get narrower towards the
// poles; the width is taken once per degree of latitude, so fields line up.
const FIELD_LAT = RADIUS_M / M_PER_DEG;
const fieldLon = (lat) => FIELD_LAT / Math.max(0.01, Math.cos(rad(Math.min(89.5, Math.floor(Math.abs(lat)) + 0.5))));

/** The middle of the field a position is in. */
function roundToField({ lat, lon }) {
    const width = fieldLon(lat);
    return {
        lat: (Math.floor(lat / FIELD_LAT) + 0.5) * FIELD_LAT,
        lon: (Math.floor(lon / width) + 0.5) * width,
    };
}

/** Two rounded positions in the same field or in fields next to each other. */
function areNeighbours(a, b) {
    const gap = Math.abs(a.lon - b.lon);
    return Math.abs(a.lat - b.lat) < 1.5 * FIELD_LAT && Math.min(gap, 360 - gap) < 1.5 * fieldLon(a.lat);
}

function distanceM(a, b) {
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const h =
        Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** { lat, lon, acc } from a request body, or null when it is not a usable position. */
function readPosition(body) {
    const lat = Number(body?.lat);
    const lon = Number(body?.lon);
    const acc = Number(body?.acc);
    if (body?.lat == null || body?.lon == null || body?.acc == null) return null;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(acc)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180 || acc < 0) return null;
    // 0,0 is what a broken location service reports.
    if (lat === 0 && lon === 0) return null;
    return { lat, lon, acc };
}

const dayOf = (time) => Math.floor(time / 86400000);

/**
 * @param {object} deps
 * @param {object} deps.store      getMode, seenBy, markSeen (utils/nearbyStore.js)
 * @param {(id: string) => Promise<Set<string>>} deps.knownTo  ids `id` already knows (symmetric)
 * @param {(viewer: string, id: string) => Promise<object|null>} deps.cardFor  what `viewer` is shown about `id`
 * @param {(profileId: string, event: string, payload: object) => boolean} deps.emit  false when nobody is listening
 * @param {() => number} [deps.now]
 */
function createNearby({ store, knownTo, cardFor, emit, now = Date.now }) {
    // profileId -> { lat, lon, at, cell }, rounded to the field
    const live = new Map();
    // profileId -> { lat, lon, at }: the last position, for the jump check only
    const trail = new Map();
    // cell key -> Set<profileId>
    const cells = new Map();
    // profileId -> time they were last told about somebody
    const lastPopupAt = new Map();
    // profileId -> { day, count }
    const popupsToday = new Map();
    // "viewer:person" -> { count, at }: how often this viewer was told about them
    const offers = new Map();
    // profileId -> time until which this person is ignored
    const suspectUntil = new Map();
    let lastPrune = 0;

    const cellOf = (pos) => {
        const row = Math.floor((pos.lat + 90) / CELL_DEG);
        const col = ((Math.floor((pos.lon + 180) / CELL_DEG) % LON_CELLS) + LON_CELLS) % LON_CELLS;
        return { row, col, key: `${row}:${col}` };
    };

    const forget = (id) => {
        const entry = live.get(id);
        if (!entry) return;
        live.delete(id);
        const set = cells.get(entry.cell);
        if (set) {
            set.delete(id);
            if (!set.size) cells.delete(entry.cell);
        }
    };

    const place = (id, pos, time) => {
        forget(id);
        const { lat, lon } = roundToField(pos);
        const { key } = cellOf({ lat, lon });
        live.set(id, { lat, lon, at: time, cell: key });
        if (!cells.has(key)) cells.set(key, new Set());
        cells.get(key).add(id);
    };

    const prune = (time) => {
        if (time - lastPrune < PRUNE_EVERY_MS && live.size < MAX_TRACKED) return;
        lastPrune = time;
        for (const [id, entry] of live) if (time - entry.at > FRESH_MS) forget(id);
        for (const [id, until] of suspectUntil) if (until <= time) suspectUntil.delete(id);
        for (const [id, entry] of trail) if (time - entry.at > TRAIL_MS) trail.delete(id);
        for (const [pair, entry] of offers) if (time - entry.at > REMEMBER_OFFERS_MS) offers.delete(pair);
        for (const [id, at] of lastPopupAt) if (time - at > COOLDOWN_MS) lastPopupAt.delete(id);
        const today = dayOf(time);
        for (const [id, entry] of popupsToday) if (entry.day !== today) popupsToday.delete(id);
        // Still too many (a flood of made-up accounts): drop the oldest.
        for (const id of live.keys()) {
            if (live.size < MAX_TRACKED) break;
            forget(id);
        }
        for (const id of trail.keys()) {
            if (trail.size < MAX_TRACKED) break;
            trail.delete(id);
        }
    };

    const isSuspect = (id, time) => (suspectUntil.get(id) || 0) > time;

    const mayPopup = (id, time) => {
        if (time - (lastPopupAt.get(id) || -Infinity) < COOLDOWN_MS) return false;
        const today = popupsToday.get(id);
        return !(today && today.day === dayOf(time) && today.count >= DAILY_MAX);
    };

    /** `viewer` is told about `other` now. */
    const countOffer = async (viewer, other, time) => {
        lastPopupAt.set(viewer, time);
        const today = popupsToday.get(viewer);
        if (today && today.day === dayOf(time)) today.count += 1;
        else popupsToday.set(viewer, { day: dayOf(time), count: 1 });

        const pair = `${viewer}:${other}`;
        const count = (offers.get(pair)?.count || 0) + 1;
        offers.set(pair, { count, at: time });
        if (count >= MAX_OFFERS) await store.markSeen(viewer, other);
    };

    /** Fresh, trusted people in the field of `id` or next to it, nearest first. */
    const around = (id, time) => {
        const me = live.get(id);
        if (!me) return [];
        const { row, col } = cellOf(me);
        const span = Math.min(LON_CELLS, Math.ceil((1.5 * fieldLon(me.lat)) / CELL_DEG));
        const found = [];
        const checked = new Set();
        for (let r = row - 1; r <= row + 1; r += 1) {
            for (let c = col - span; c <= col + span; c += 1) {
                const key = `${r}:${((c % LON_CELLS) + LON_CELLS) % LON_CELLS}`;
                if (checked.has(key)) continue;
                checked.add(key);
                for (const other of cells.get(key) || []) {
                    if (other === id) continue;
                    const entry = live.get(other);
                    if (!entry || time - entry.at > FRESH_MS || isSuspect(other, time)) continue;
                    if (areNeighbours(me, entry)) found.push({ id: other, distance: distanceM(me, entry) });
                }
            }
        }
        return found.sort((a, b) => a.distance - b.distance);
    };

    /**
     * `profileId` reports where it is. Answers { mode, person }: `person` is
     * the new unknown profile to show now, or null.
     */
    async function here(profileId, position) {
        const id = String(profileId);
        const time = now();
        prune(time);

        const mode = await store.getMode(id);
        if (mode !== 'on') {
            forget(id);
            return { mode, person: null };
        }
        const pos = readPosition(position);
        if (!pos || pos.acc > MAX_ACCURACY_M) {
            forget(id);
            return { mode, person: null, reason: pos ? 'imprecise' : 'invalid' };
        }

        const before = trail.get(id);
        if (before) {
            const seconds = Math.max(0, (time - before.at) / 1000);
            if (distanceM(before, pos) > JUMP_MIN_M + MAX_SPEED_MPS * seconds) {
                suspectUntil.set(id, time + SUSPECT_MS);
            }
        }
        trail.delete(id); // set again below, so that the oldest come first
        trail.set(id, { lat: pos.lat, lon: pos.lon, at: time });
        place(id, pos, time);
        if (isSuspect(id, time)) return { mode, person: null };

        const close = around(id, time);
        if (!close.length) return { mode, person: null };

        const known = await knownTo(id);
        const strangers = close.filter((entry) => !known.has(entry.id));
        if (!strangers.length) return { mode, person: null };

        // The person who just arrived.
        let person = null;
        if (mayPopup(id, time)) {
            const seen = await store.seenBy(id);
            for (const entry of strangers) {
                if (seen.has(entry.id)) continue;
                person = await cardFor(id, entry.id);
                if (!person) continue;
                // Asked again: another request may have been answered meanwhile.
                if (mayPopup(id, time)) await countOffer(id, entry.id, time);
                else person = null;
                break;
            }
        }

        // The people who were already here.
        let told = 0;
        for (const entry of strangers) {
            if (told >= MAX_NOTIFY) break;
            const other = entry.id;
            if (!mayPopup(other, time)) continue;
            const seen = await store.seenBy(other);
            if (seen.has(id)) continue;
            const card = await cardFor(other, id);
            if (!card || !mayPopup(other, time)) continue;
            if (emit(other, 'nearby:person', { person: card })) {
                await countOffer(other, id, time);
                told += 1;
            }
        }

        return { mode, person };
    }

    /** The client showed its popup about `seenId`: never announce that pair again. */
    async function seen(viewerId, seenId) {
        const viewer = String(viewerId);
        const person = String(seenId);
        // Only somebody they were told about: each one is a row in the table.
        if (!offers.has(`${viewer}:${person}`)) return false;
        return Boolean(await store.markSeen(viewer, person));
    }

    /** The app was closed, signed out, or the feature turned off. The trail stays for the jump check. */
    const leave = (profileId) => forget(String(profileId));

    return { here, seen, leave, _live: live, _cells: cells, _suspectUntil: suspectUntil, _trail: trail };
}

// ------------------------------------------------------------ live instance

let instance = null;

/** The engine wired to the database and the socket server. */
function nearby(io) {
    if (instance) {
        if (io) instance._io = io;
        return instance;
    }
    const { prisma } = require('./db');
    const cache = require('./cache');
    const store = require('./nearbyStore');

    // Symmetric: whoever I know, knows me.
    const knownTo = (id) =>
        cache.wrap(`nearby:known:${id}`, RELATIONS_TTL_MS, ['ProfileConnect', 'ConnectRequest', 'Block'], async () => {
            const [connects, requests, blocks] = await Promise.all([
                prisma.profileConnect.findMany({
                    where: { OR: [{ profile: id }, { connect: id }] },
                    select: { profile: true, connect: true },
                }),
                prisma.connectRequest.findMany({
                    where: { OR: [{ profile: id }, { requester: id }] },
                    select: { profile: true, requester: true },
                }),
                prisma.block.findMany({
                    where: { OR: [{ profile: id }, { blocked: id }] },
                    select: { profile: true, blocked: true },
                }),
            ]);
            const known = new Set();
            for (const row of connects) known.add(String(row.profile === id ? row.connect : row.profile));
            for (const row of requests) known.add(String(row.profile === id ? row.requester : row.profile));
            for (const row of blocks) known.add(String(row.profile === id ? row.blocked : row.profile));
            known.delete(id);
            return known;
        });

    const profileCard = (id) =>
        cache.wrap(`nearby:card:${id}`, CARD_TTL_MS, ['Profile'], () =>
            prisma.profile.findUnique({
                where: { id },
                select: {
                    id: true,
                    fullName: true,
                    displayName: true,
                    username: true,
                    profilePic: true,
                    bio: true,
                    isVerified: true,
                    isOfficial: true,
                },
            }),
        );

    // Connects both have, the official account (everyone's connect) left out.
    const mutualCount = async (viewer, id) => {
        try {
            const mine = await prisma.profileConnect.findMany({
                where: { profile: viewer, connectDoc: { isOfficial: false } },
                select: { connect: true },
            });
            if (!mine.length) return 0;
            return await prisma.profileConnect.count({
                where: { profile: id, connect: { in: mine.map((row) => row.connect) } },
            });
        } catch (error) {
            return 0;
        }
    };

    const cardFor = async (viewer, id) => {
        const row = await profileCard(id);
        if (!row || row.isOfficial) return null;
        return {
            _id: row.id,
            fullName: row.fullName || row.displayName || 'Connect user',
            username: row.username || '',
            profilePic: row.profilePic || '',
            bio: String(row.bio || '').slice(0, 140),
            isVerified: Boolean(row.isVerified),
            mutualConnects: await mutualCount(viewer, id),
        };
    };

    const emit = (profileId, event, payload) => {
        const server = instance._io;
        const room = server?.sockets?.adapter?.rooms?.get(String(profileId));
        if (!server || !room || !room.size) return false;
        server.to(String(profileId)).emit(event, payload);
        return true;
    };

    instance = createNearby({ store, knownTo, cardFor, emit });
    instance._io = io || null;
    return instance;
}

module.exports = {
    nearby,
    createNearby,
    readPosition,
    distanceM,
    RADIUS_M,
    FRESH_MS,
    MAX_ACCURACY_M,
    COOLDOWN_MS,
    DAILY_MAX,
};
