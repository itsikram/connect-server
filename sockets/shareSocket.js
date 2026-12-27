const { prisma } = require('../utils/db');
const blocks = require('../utils/blocks');
const { createLimit } = require('../utils/limits');

// Connect Share: send files to someone nearby or, live, to a connect who is
// online anywhere.
//
// Nearby ("lan"): the files go straight from one phone to the other over the
// Wi-Fi/hotspot they are both on. Each phone with the Connect Share screen
// open runs a small receiver on its local address. Phones find each other
// three ways: this server (devices whose internet traffic leaves from the
// same public address AND who share a local subnet), a UDP broadcast on the
// local network, and an NFC tap. This server never carries nearby files; it
// only tells each device who is near, and lets a receiver check that an offer
// on its local network really comes from the account it claims ("verify").
//
// Live ("live"): to a connect who is online but not on the same network. The
// server relays the bytes in 1 MiB chunks over plain HTTP (see
// Routes/shareRoutes.js) while both sides are online. Nothing is stored: at
// most BUFFER_MAX bytes per transfer are held in memory, and a sender waits
// when the receiver falls behind.
//
// Client -> server
//   share:hello   { deviceName, platform, visibility, lan: { ips: [{ ip, prefix }], port, key }, nfc }
//                 ack { ok, deviceId }
//   share:bye     {}
//   share:offer   { tid, to, toDevice?, via: 'lan'|'live', files: [{ name, size, mime }], total }
//                 ack { ok, code? }   (lan: only announces the transfer for share:verify)
//   share:answer  { tid, accept }     ack { ok, code? }
//   share:progress { tid, bytes }     receiver's progress, passed on to the sender
//   share:done    { tid }             receiver has every file
//   share:cancel  { tid }
//   share:verify  { tid }             ack { ok, from, files }  was this lan offer announced to me, and
//                 with which files? Good for one answer.
//   share:lookup  { profileId }       ack { ok, card }  profile for an NFC tap
// Server -> client
//   share:nearby   { devices: [{ deviceId, profileId, name, profilePic, username, verified,
//                    deviceName, platform, own, connect, sameSubnet, lan, nfc }] }
//   share:incoming { tid, via: 'live', from, files, total, at }
//   share:answered { tid, accept, deviceName }
//   share:progress { tid, bytes }
//   share:closed   { tid, reason, by }  reason: declined | cancelled | done | expired | timeout | answered-elsewhere

const MAX_ID_LENGTH = 64;
const MAX_FILES = 500;
const MAX_FILE_NAME = 200;
const MAX_DEVICE_NAME = 48;
const MAX_IPS = 4;
const CHUNK_MAX = 1024 * 1024;
const BUFFER_MAX = Number(process.env.SHARE_RELAY_BUFFER_BYTES) || 4 * CHUNK_MAX;
const RELAY_WAIT_MS = Number(process.env.SHARE_RELAY_WAIT_MS) || 25000;
const OFFER_TTL_MS = Number(process.env.SHARE_OFFER_TTL_MS) || 90000;
const IDLE_MS = Number(process.env.SHARE_IDLE_MS) || 90000;
const ANNOUNCE_TTL_MS = 10 * 60 * 1000;
const ANSWERED_TTL_MS = 10 * 1000; // the apps ask once more when an answer was late or lost
const RELATIONS_TTL_MS = 60 * 1000;
const LIVE_MAX_BYTES = Number(process.env.SHARE_LIVE_MAX_BYTES) || 4 * 1024 ** 3;
const LIVE_MAX_TRANSFERS = Number(process.env.SHARE_LIVE_MAX_TRANSFERS) || 40;
const LIVE_MAX_PER_PROFILE = 3;
const RELAY_MAX_WAITING = 4; // the app sends one chunk at a time
const RECHECK_MS = Number(process.env.SHARE_RECHECK_MS) || 5000;
const NEARBY_DEBOUNCE_MS = Number(process.env.SHARE_NEARBY_DEBOUNCE_MS) || 250;
const VISIBILITY = new Set(['everyone', 'connects', 'hidden']);

// socketId -> device on the Connect Share screen
const devices = new Map();
// network key (public address) -> Set<socketId>
const groups = new Map();
const groupTimers = new Map();
// tid -> live transfer
const transfers = new Map();
// tid -> { from, deviceName, to, files, at }  lan offers, for share:verify
const announcements = new Map();
// Each is kept until it is asked for or too old. One per transfer: few send 60 in ten minutes.
const mayAnnounce = createLimit({ windowMs: ANNOUNCE_TTL_MS, max: 60 });

const validId = (value) => (typeof value === 'string' || typeof value === 'number')
    && String(value).length > 0 && String(value).length <= MAX_ID_LENGTH;
const validTid = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const roomSockets = (io, room) => io.sockets.adapter.rooms.get(String(room)) || new Set();

// ---------------------------------------------------------------- addresses

function normalizeIp(raw) {
    let ip = String(raw || '').trim().toLowerCase();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
    return ip;
}

/**
 * Devices behind the same router reach the server from one IPv4 address.
 * Over IPv6 each device has its own address, but they share the /64 prefix.
 */
function networkKeyOf(socket) {
    const headers = socket.handshake?.headers || {};
    // Each proxy adds the address it saw at the end; what stands before may be made up.
    const forwarded = String(headers['x-forwarded-for'] || '').split(',').map(normalizeIp).filter(isPublicIp).at(-1);
    const ip = normalizeIp(headers['cf-connecting-ip'] || forwarded || socket.handshake?.address || '');
    if (!ip) return '';
    if (ip.includes(':')) {
        const parts = ip.split('::')[0].split(':').filter(Boolean);
        return `v6:${parts.slice(0, 4).join(':')}`;
    }
    return `v4:${ip}`;
}

function ipv4ToInt(ip) {
    const parts = String(ip).split('.');
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number(part);
        if (n > 255) return null;
        value = value * 256 + n;
    }
    return value;
}

const intToIpv4 = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

// Only addresses another phone on the same Wi-Fi/hotspot can reach.
function isPrivateIpv4(n) {
    const a = Math.floor(n / 2 ** 24);
    const b = Math.floor(n / 2 ** 16) % 256;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// An address on the internet, not one between our own proxies.
function isPublicIp(ip) {
    if (ip.includes(':')) return !/^(::1?$|f[cd]|fe[89ab])/.test(ip);
    const n = ipv4ToInt(ip);
    return n !== null && !isPrivateIpv4(n) && !/^(0|127|169\.254|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip);
}

function subnetOf(ip, prefix) {
    const n = ipv4ToInt(ip);
    const p = Number(prefix);
    if (n === null || !Number.isInteger(p) || p < 8 || p > 30) return null;
    const size = 2 ** (32 - p);
    return `${intToIpv4(Math.floor(n / size) * size)}/${p}`;
}

function sanitizeLan(lan) {
    if (!lan || typeof lan !== 'object') return null;
    const port = Number(lan.port);
    const key = typeof lan.key === 'string' && /^[A-Za-z0-9]{8,48}$/.test(lan.key) ? lan.key : null;
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !key) return null;
    const ips = [];
    const subnets = [];
    for (const entry of Array.isArray(lan.ips) ? lan.ips.slice(0, MAX_IPS * 2) : []) {
        const ip = clean(entry?.ip ?? entry, 15);
        const n = ipv4ToInt(ip);
        if (n === null || !isPrivateIpv4(n) || ips.includes(ip)) continue;
        const subnet = subnetOf(ip, entry?.prefix ?? 24) || subnetOf(ip, 24);
        ips.push(ip);
        if (subnet && !subnets.includes(subnet)) subnets.push(subnet);
        if (ips.length >= MAX_IPS) break;
    }
    if (!ips.length) return null;
    return { ips, port, key, subnets };
}

// ------------------------------------------------------------- people data

async function profileCard(id) {
    try {
        const row = await prisma.profile.findUnique({
            where: { id: String(id) },
            select: { id: true, fullName: true, profilePic: true, username: true, isVerified: true },
        });
        if (!row) return null;
        return {
            profileId: String(row.id),
            name: row.fullName || row.username || 'Connect user',
            profilePic: row.profilePic || '',
            username: row.username || '',
            verified: Boolean(row.isVerified),
        };
    } catch (_) {
        return null;
    }
}

// Who I am connected with and who I may not see (blocked either way), or null
// when the database can't tell.
async function loadRelations(profileId) {
    const me = String(profileId);
    try {
        const [connects, blocked] = await Promise.all([
            prisma.profileConnect.findMany({ where: { profile: me }, select: { connect: true } }),
            blocks.blockedAround(me),
        ]);
        return { connects: new Set((connects || []).map((row) => String(row.connect))), blocked: new Set(blocked), at: Date.now() };
    } catch (_) {
        return null;
    }
}

/** Throws when the database can't tell. */
async function maySend(me, peer) {
    const [connects, blocked] = await Promise.all([
        prisma.profileConnect.count({ where: { profile: String(me), connect: String(peer) } }),
        blocks.isBlockedBetween(me, peer),
    ]);
    return connects > 0 && !blocked;
}

const areConnects = (me, peer) => maySend(me, peer).catch(() => false);
const isBlockedBetween = (me, peer) => blocks.isBlockedBetween(me, peer).catch(() => true);

// ------------------------------------------------------------ nearby lists

function canSee(viewer, target) {
    if (viewer.socketId === target.socketId) return false;
    if (viewer.profileId === target.profileId) return true; // my other devices
    if (target.visibility === 'hidden') return false;
    if (viewer.rel.blocked.has(target.profileId) || target.rel.blocked.has(viewer.profileId)) return false;
    if (target.visibility === 'connects' && !target.rel.connects.has(viewer.profileId)) return false;
    return true;
}

function nearbyFor(viewer) {
    const list = [];
    const members = groups.get(viewer.netKey) || new Set();
    for (const socketId of members) {
        const target = devices.get(socketId);
        if (!target || !canSee(viewer, target)) continue;
        const own = viewer.profileId === target.profileId;
        const connect = target.rel.connects.has(viewer.profileId) || viewer.rel.connects.has(target.profileId);
        const sameSubnet = Boolean(viewer.lan && target.lan
            && target.lan.subnets.some((subnet) => viewer.lan.subnets.includes(subnet)));
        // Strangers behind the same public address but on another local
        // network are most likely not near at all (mobile carriers put many
        // customers behind one address): leave them out.
        if (!own && !connect && !sameSubnet) continue;
        list.push({
            deviceId: target.socketId,
            profileId: target.profileId,
            name: target.card?.name || 'Connect user',
            profilePic: target.card?.profilePic || '',
            username: target.card?.username || '',
            verified: Boolean(target.card?.verified),
            deviceName: target.deviceName,
            platform: target.platform,
            own,
            connect,
            sameSubnet,
            nfc: target.nfc,
            lan: target.lan ? { ips: target.lan.ips, port: target.lan.port, key: target.lan.key } : null,
        });
    }
    return list;
}

function sendNearby(io, socketId) {
    const viewer = devices.get(socketId);
    if (viewer) io.to(socketId).emit('share:nearby', { devices: nearbyFor(viewer) });
}

function refreshGroup(io, netKey) {
    if (!netKey || groupTimers.has(netKey)) return;
    const timer = setTimeout(() => {
        groupTimers.delete(netKey);
        for (const socketId of groups.get(netKey) || []) sendNearby(io, socketId);
    }, NEARBY_DEBOUNCE_MS);
    if (timer.unref) timer.unref();
    groupTimers.set(netKey, timer);
}

function removeDevice(io, socketId) {
    const device = devices.get(socketId);
    if (!device) return;
    devices.delete(socketId);
    const members = groups.get(device.netKey);
    if (members) {
        members.delete(socketId);
        if (!members.size) groups.delete(device.netKey);
    }
    refreshGroup(io, device.netKey);
}

// ---------------------------------------------------------- live transfers

function sanitizeFiles(files) {
    if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) return null;
    const out = [];
    for (const file of files) {
        const size = Number(file?.size);
        if (!Number.isFinite(size) || size < 0 || size > Number.MAX_SAFE_INTEGER) return null;
        out.push({
            name: clean(file?.name, MAX_FILE_NAME) || 'file',
            size: Math.floor(size),
            mime: clean(file?.mime, 100) || 'application/octet-stream',
        });
    }
    return out;
}

const wake = (list) => {
    if (!list) return;
    const fns = list.splice(0, list.length);
    for (const fn of fns) fn(true);
};

function waitOn(list, ms) {
    return new Promise((resolve) => {
        let done = false;
        const fn = (value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => {
            const index = list.indexOf(fn);
            if (index >= 0) list.splice(index, 1);
            fn(false);
        }, Math.max(0, ms));
        list.push(fn);
    });
}

function closeTransfer(io, tid, reason, by) {
    const transfer = transfers.get(tid);
    if (!transfer) return;
    transfers.delete(tid);
    transfer.closed = reason;
    if (transfer.offerTimer) clearTimeout(transfer.offerTimer);
    transfer.chunks.clear();
    transfer.buffered = 0;
    wake(transfer.roomWaiters);
    for (const list of transfer.chunkWaiters.values()) wake(list);
    transfer.chunkWaiters.clear();
    const payload = { tid, reason, by: by ? String(by) : null };
    io.to(transfer.from).emit('share:closed', payload);
    if (transfer.to !== transfer.from) io.to(transfer.to).emit('share:closed', payload);
}

function sweep(io) {
    const now = Date.now();
    for (const [tid, transfer] of transfers) {
        if (transfer.state === 'accepted' && now - transfer.lastActivity > IDLE_MS) closeTransfer(io, tid, 'timeout');
    }
    for (const [tid, entry] of announcements) {
        if (now - entry.at > ANNOUNCE_TTL_MS) announcements.delete(tid);
    }
}

const chunkKey = (file, seq) => `${file}:${seq}`;

// A request for chunk `seq` of `file` confirms that every chunk before it
// arrived, so those can go. The newest one stays until then: if its reply was
// lost on the way, the receiver asks for it again.
function dropBefore(transfer, file, seq) {
    for (const [key, buf] of transfer.chunks) {
        const [f, s] = key.split(':').map(Number);
        if (f < file || (f === file && s < seq)) {
            transfer.chunks.delete(key);
            transfer.buffered -= buf.length;
        }
    }
    wake(transfer.roomWaiters);
}

/** A transfer can take an hour: it ends when the two are no longer connects or one blocks the other. */
async function recheck(transfer) {
    if (transfer.from === transfer.to || Date.now() - transfer.checkedAt < RECHECK_MS) return;
    transfer.checkedAt = Date.now();
    // It was allowed at the start, so a database that can't tell right now doesn't cut it off.
    if (!(await maySend(transfer.from, transfer.to).catch(() => true))) transfer.close('cancelled');
}

function relayCheck(transfer, profileId, side, file, seq) {
    if (!transfer) return 410;
    if (String(profileId) !== (side === 'from' ? transfer.from : transfer.to)) return 403;
    if (transfer.state !== 'accepted') return 409;
    if (!Number.isInteger(file) || file < 0 || file >= transfer.files.length) return 400;
    if (!Number.isInteger(seq) || seq < 0 || seq > 10 ** 7) return 400;
    return 0;
}

/** Sender's chunk. Waits while the receiver is BUFFER_MAX behind. */
async function relayPut(tid, profileId, file, seq, buf) {
    const transfer = transfers.get(String(tid));
    const status = relayCheck(transfer, profileId, 'from', file, seq);
    if (status) return { status };
    if (!Buffer.isBuffer(buf) || !buf.length || buf.length > CHUNK_MAX) return { status: 400 };
    await recheck(transfer);
    if (transfer.closed) return { status: 410 };
    const key = chunkKey(file, seq);
    const old = transfer.chunks.get(key);
    if (old) {
        transfer.chunks.delete(key);
        transfer.buffered -= old.length;
    }
    const deadline = Date.now() + RELAY_WAIT_MS;
    while (transfer.chunks.size && transfer.buffered + buf.length > BUFFER_MAX) {
        // Every waiting chunk is held in memory on top of the buffer.
        if (transfer.roomWaiters.length >= RELAY_MAX_WAITING) return { status: 429 };
        const woke = await waitOn(transfer.roomWaiters, deadline - Date.now());
        if (transfer.closed) return { status: 410 };
        if (!woke && transfer.buffered + buf.length > BUFFER_MAX) return { status: 429 };
    }
    transfer.chunks.set(key, buf);
    transfer.buffered += buf.length;
    transfer.lastActivity = Date.now();
    const waiting = transfer.chunkWaiters.get(key);
    if (waiting) {
        transfer.chunkWaiters.delete(key);
        wake(waiting);
    }
    return { status: 200 };
}

/** Receiver asks for a chunk; waits up to RELAY_WAIT_MS for it (204 = ask again). */
async function relayGet(tid, profileId, file, seq) {
    const transfer = transfers.get(String(tid));
    const status = relayCheck(transfer, profileId, 'to', file, seq);
    if (status) return { status };
    await recheck(transfer);
    if (transfer.closed) return { status: 410 };
    dropBefore(transfer, file, seq);
    transfer.lastActivity = Date.now();
    const key = chunkKey(file, seq);
    if (!transfer.chunks.has(key)) {
        if (!transfer.chunkWaiters.has(key)) transfer.chunkWaiters.set(key, []);
        await waitOn(transfer.chunkWaiters.get(key), RELAY_WAIT_MS);
        if (transfer.closed) return { status: 410 };
        if (!transfer.chunks.has(key)) return { status: 204 };
    }
    transfer.lastActivity = Date.now();
    return { status: 200, buf: transfer.chunks.get(key) };
}

// ------------------------------------------------------------------ socket

let sweeper = null;

module.exports = function shareSocket(io, socket, profileId) {
    const me = String(profileId);
    if (!sweeper) {
        sweeper = setInterval(() => sweep(io), 15000);
        if (sweeper.unref) sweeper.unref();
    }
    const reply = (ack) => (typeof ack === 'function' ? ack : () => {});

    socket.on('share:hello', async (body = {}, ack) => {
        const done = reply(ack);
        const visibility = VISIBILITY.has(body?.visibility) ? body.visibility : 'everyone';
        const previous = devices.get(socket.id);
        const rel = previous && Date.now() - previous.rel.at < RELATIONS_TTL_MS ? previous.rel : await loadRelations(me);
        // Without the blocks nobody can be told who may see this device: on no list then.
        if (!rel) {
            removeDevice(io, socket.id);
            return done({ ok: false, code: 'unavailable' });
        }
        const card = previous?.card || (await profileCard(me)) || { profileId: me, name: 'Connect user', profilePic: '' };
        if (!socket.connected) return undefined;
        const netKey = networkKeyOf(socket);
        const device = {
            socketId: socket.id,
            profileId: me,
            card,
            rel,
            netKey,
            visibility,
            deviceName: clean(body?.deviceName, MAX_DEVICE_NAME) || 'Phone',
            platform: clean(body?.platform, 16) || 'unknown',
            nfc: Boolean(body?.nfc),
            lan: sanitizeLan(body?.lan),
            at: Date.now(),
        };
        if (previous && previous.netKey !== netKey) {
            groups.get(previous.netKey)?.delete(socket.id);
            refreshGroup(io, previous.netKey);
        }
        devices.set(socket.id, device);
        if (netKey) {
            if (!groups.has(netKey)) groups.set(netKey, new Set());
            groups.get(netKey).add(socket.id);
        }
        done({ ok: true, deviceId: socket.id });
        refreshGroup(io, netKey);
        return undefined;
    });

    socket.on('share:bye', () => removeDevice(io, socket.id));

    socket.on('share:lookup', async ({ profileId: target } = {}, ack) => {
        const done = reply(ack);
        if (!validId(target)) return done({ ok: false, code: 'invalid' });
        if (String(target) !== me && (await isBlockedBetween(me, target))) return done({ ok: false, code: 'unavailable' });
        const card = await profileCard(target);
        done(card ? { ok: true, card } : { ok: false, code: 'not_found' });
    });

    socket.on('share:offer', async (body = {}, ack) => {
        const done = reply(ack);
        const { tid, to, toDevice } = body || {};
        const via = body?.via === 'live' ? 'live' : 'lan';
        const files = sanitizeFiles(body?.files);
        if (!validTid(tid) || !validId(to) || !files) return done({ ok: false, code: 'invalid' });
        const peer = String(to);
        const total = files.reduce((sum, file) => sum + file.size, 0);
        const deviceName = devices.get(socket.id)?.deviceName || clean(body?.deviceName, MAX_DEVICE_NAME) || '';

        if (via === 'lan') {
            if (!mayAnnounce(me)) return done({ ok: false, code: 'busy' });
            if (peer !== me && (await isBlockedBetween(me, peer))) return done({ ok: false, code: 'unavailable' });
            // The sender may announce again; somebody else can't take the tid over.
            const known = announcements.get(tid);
            if (transfers.has(tid) || (known && known.from !== me)) return done({ ok: false, code: 'invalid' });
            announcements.set(tid, { from: me, deviceName, to: peer, files, at: Date.now() });
            return done({ ok: true });
        }

        if (total > LIVE_MAX_BYTES) return done({ ok: false, code: 'too_big' });
        if (peer !== me && !(await areConnects(me, peer))) return done({ ok: false, code: 'not_connected' });
        const card = (await profileCard(me)) || { profileId: me, name: 'Connect user', profilePic: '' };
        // Nothing waits from here on: offers sent at the same time count each other.
        if (transfers.has(tid) || announcements.has(tid)) return done({ ok: false, code: 'invalid' });
        let mine = 0;
        for (const transfer of transfers.values()) if (transfer.from === me) mine += 1;
        if (transfers.size >= LIVE_MAX_TRANSFERS || mine >= LIVE_MAX_PER_PROFILE) return done({ ok: false, code: 'busy' });
        const targets = [...roomSockets(io, peer)].filter((id) => id !== socket.id
            && (!validId(toDevice) || id === String(toDevice)));
        if (!targets.length) return done({ ok: false, code: 'offline' });
        if (!socket.connected) return undefined;

        const transfer = {
            tid,
            from: me,
            fromSocket: socket.id,
            to: peer,
            toSocket: null,
            files,
            total,
            state: 'offered',
            createdAt: Date.now(),
            checkedAt: Date.now(),
            lastActivity: Date.now(),
            chunks: new Map(),
            buffered: 0,
            roomWaiters: [],
            chunkWaiters: new Map(),
            closed: null,
            close: (reason) => closeTransfer(io, tid, reason),
        };
        transfer.offerTimer = setTimeout(() => {
            if (transfers.get(tid) === transfer && transfer.state === 'offered') closeTransfer(io, tid, 'expired');
        }, OFFER_TTL_MS);
        if (transfer.offerTimer.unref) transfer.offerTimer.unref();
        transfers.set(tid, transfer);
        const incoming = { tid, via: 'live', from: { ...card, deviceName }, files, total, at: Date.now() };
        for (const id of targets) io.to(id).emit('share:incoming', incoming);
        return done({ ok: true });
    });

    socket.on('share:answer', async ({ tid, accept } = {}, ack) => {
        const done = reply(ack);
        const transfer = validTid(tid) ? transfers.get(tid) : null;
        if (!transfer || transfer.to !== me || socket.id === transfer.fromSocket) return done({ ok: false, code: 'gone' });
        if (transfer.state !== 'offered') return done({ ok: false, code: 'answered' });
        if (!accept) {
            io.to(transfer.fromSocket).emit('share:answered', { tid, accept: false });
            closeTransfer(io, tid, 'declined', me);
            return done({ ok: true });
        }
        if (transfer.from !== me) {
            // Without an answer from the database the offer stays open.
            const allowed = await maySend(me, transfer.from).catch(() => null);
            if (allowed === null) return done({ ok: false, code: 'unavailable' });
            if (!allowed) {
                transfer.close('cancelled');
                return done({ ok: false, code: 'gone' });
            }
        }
        // Another device may have answered, or the sender given up, during the check.
        if (transfer.closed) return done({ ok: false, code: 'gone' });
        if (transfer.state !== 'offered') return done({ ok: false, code: 'answered' });
        clearTimeout(transfer.offerTimer);
        transfer.state = 'accepted';
        transfer.toSocket = socket.id;
        transfer.lastActivity = Date.now();
        const deviceName = devices.get(socket.id)?.deviceName || '';
        io.to(transfer.fromSocket).emit('share:answered', { tid, accept: true, deviceName });
        for (const id of roomSockets(io, me)) {
            if (id !== socket.id && id !== transfer.fromSocket) {
                io.to(id).emit('share:closed', { tid, reason: 'answered-elsewhere', by: me });
            }
        }
        return done({ ok: true });
    });

    socket.on('share:progress', ({ tid, bytes } = {}) => {
        const transfer = validTid(tid) ? transfers.get(tid) : null;
        if (!transfer || transfer.to !== me || transfer.toSocket !== socket.id) return;
        const value = Number(bytes);
        if (!Number.isFinite(value) || value < 0) return;
        transfer.lastActivity = Date.now();
        io.to(transfer.fromSocket).volatile.emit('share:progress', { tid, bytes: Math.min(value, transfer.total) });
    });

    socket.on('share:done', ({ tid } = {}) => {
        const transfer = validTid(tid) ? transfers.get(tid) : null;
        if (!transfer || transfer.to !== me) return;
        closeTransfer(io, tid, 'done', me);
    });

    socket.on('share:cancel', ({ tid } = {}) => {
        const transfer = validTid(tid) ? transfers.get(tid) : null;
        if (!transfer || (transfer.from !== me && transfer.to !== me)) return;
        closeTransfer(io, tid, 'cancelled', me);
    });

    socket.on('share:verify', async ({ tid } = {}, ack) => {
        const done = reply(ack);
        const entry = validTid(tid) ? announcements.get(tid) : null;
        if (!entry || entry.to !== me || Date.now() - entry.at > ANNOUNCE_TTL_MS) return done({ ok: false });
        const blocked = entry.from !== me && (await isBlockedBetween(me, entry.from));
        const card = blocked ? null : await profileCard(entry.from);
        if (!card) return done({ ok: false });
        // Good for one transfer: after the first answer there is one more, for a moment.
        if (announcements.get(tid) !== entry) return done({ ok: false });
        if (entry.answered) announcements.delete(tid);
        entry.answered = true;
        entry.at = Math.min(entry.at, Date.now() - ANNOUNCE_TTL_MS + ANSWERED_TTL_MS);
        return done({ ok: true, from: { ...card, deviceName: entry.deviceName }, files: entry.files });
    });

    socket.on('disconnect', () => removeDevice(io, socket.id));
};

module.exports.relayPut = relayPut;
module.exports.relayGet = relayGet;
module.exports.CHUNK_MAX = CHUNK_MAX;
// Exposed for tests.
module.exports.devices = devices;
module.exports.groups = groups;
module.exports.transfers = transfers;
module.exports.announcements = announcements;
module.exports.networkKeyOf = networkKeyOf;
module.exports.subnetOf = subnetOf;
module.exports.sanitizeLan = sanitizeLan;
