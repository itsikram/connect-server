// People nearby: what the server keeps in the database.
//
//   nearbyprefs  one row per profile that made a choice: 'on' or 'off'.
//                No row means the person was never asked ('ask'): they are
//                neither shown to people near them nor told about them.
//   nearbyseen   (viewer, seen): `viewer` was already told about `seen`, so
//                that person is not "new" to them and never pops up again.
//
// Positions are never written here or anywhere else in the database. They
// are held in memory only (utils/nearbyPeople.js) and fade after minutes.
const { prisma } = require('./db');

const MODES = new Set(['on', 'off']);
const UNASKED = 'ask';
const MODE_TTL_MS = 5 * 60 * 1000;
const MODE_CACHE_MAX = 20000;
const SEEN_CACHE_MAX = 3000;
const MAX_ID_LENGTH = 32;

// profile -> { mode, at }
const modeCache = new Map();
// viewer -> Set of profile ids (complete once loaded; kept in step by markSeen)
const seenCache = new Map();

const validId = (value) => {
    const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    return id.length > 0 && id.length <= MAX_ID_LENGTH && /^[A-Za-z0-9_-]+$/.test(id);
};

/** true / 'on' -> 'on', false / 'off' -> 'off', anything else -> null. */
const normalizeMode = (value) => {
    if (value === true) return 'on';
    if (value === false) return 'off';
    const mode = String(value ?? '').trim().toLowerCase();
    if (mode === 'true') return 'on';
    if (mode === 'false') return 'off';
    return MODES.has(mode) ? mode : null;
};

// Live databases are not migrated automatically; create the tables on first use.
let tablesReady = null;
const ensureTables = () => {
    if (!tablesReady) {
        tablesReady = (async () => {
            await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`nearbyprefs\` (
        \`profile\` VARCHAR(32) NOT NULL,
        \`mode\` VARCHAR(8) NOT NULL DEFAULT 'off',
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`profile\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
            await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`nearbyseen\` (
        \`viewer\` VARCHAR(32) NOT NULL,
        \`seen\` VARCHAR(32) NOT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`viewer\`, \`seen\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        })().catch((error) => {
            tablesReady = null;
            throw error;
        });
    }
    return tablesReady;
};

const rememberMode = (profile, mode) => {
    if (modeCache.size >= MODE_CACHE_MAX) modeCache.clear();
    modeCache.set(profile, { mode, at: Date.now() });
};

/** 'on', 'off' or 'ask' (never chosen). A failed lookup answers 'off': nobody is shown by mistake. */
async function getMode(profileId) {
    const profile = String(profileId || '');
    if (!validId(profile)) return 'off';
    const hit = modeCache.get(profile);
    if (hit && Date.now() - hit.at < MODE_TTL_MS) return hit.mode;
    try {
        await ensureTables();
        const rows = await prisma.$queryRawUnsafe(
            'SELECT `mode` FROM `nearbyprefs` WHERE `profile` = ? LIMIT 1', profile,
        );
        const mode = rows && rows[0] ? normalizeMode(rows[0].mode) || 'off' : UNASKED;
        rememberMode(profile, mode);
        return mode;
    } catch (error) {
        console.warn('People nearby setting lookup failed:', error?.message || error);
        return 'off';
    }
}

/** Saves the choice. Throws (status 400) on anything but on / off / true / false. */
async function setMode(profileId, value) {
    const profile = String(profileId || '');
    const mode = normalizeMode(value);
    if (!validId(profile)) throw new Error('profile is required');
    if (!mode) {
        const error = new Error('Invalid choice. Use on or off');
        error.status = 400;
        throw error;
    }
    await ensureTables();
    await prisma.$executeRawUnsafe(
        'INSERT INTO `nearbyprefs` (`profile`, `mode`, `updatedAt`) VALUES (?, ?, CURRENT_TIMESTAMP(3)) ' +
            'ON DUPLICATE KEY UPDATE `mode` = VALUES(`mode`), `updatedAt` = CURRENT_TIMESTAMP(3)',
        profile,
        mode,
    );
    rememberMode(profile, mode);
    return mode;
}

/** Ids `viewer` was already told about. A failed lookup throws: better no popup than a repeated one. */
async function seenBy(viewerId) {
    const viewer = String(viewerId || '');
    if (!validId(viewer)) return new Set();
    const hit = seenCache.get(viewer);
    if (hit) {
        // Most recently used last, so the oldest entry is dropped first.
        seenCache.delete(viewer);
        seenCache.set(viewer, hit);
        return hit;
    }
    await ensureTables();
    const rows = await prisma.$queryRawUnsafe('SELECT `seen` FROM `nearbyseen` WHERE `viewer` = ?', viewer);
    const set = new Set((rows || []).map((row) => String(row.seen)));
    if (seenCache.size >= SEEN_CACHE_MAX) seenCache.delete(seenCache.keys().next().value);
    seenCache.set(viewer, set);
    return set;
}

/** Records that `viewer` was told about `seen`. */
async function markSeen(viewerId, seenId) {
    const viewer = String(viewerId || '');
    const seen = String(seenId || '');
    if (!validId(viewer) || !validId(seen) || viewer === seen) return false;
    await ensureTables();
    await prisma.$executeRawUnsafe(
        'INSERT IGNORE INTO `nearbyseen` (`viewer`, `seen`, `createdAt`) VALUES (?, ?, CURRENT_TIMESTAMP(3))',
        viewer,
        seen,
    );
    const cached = seenCache.get(viewer);
    if (cached) cached.add(seen);
    return true;
}

module.exports = {
    getMode,
    setMode,
    seenBy,
    markSeen,
    normalizeMode,
    validId,
    UNASKED,
    // Tests only.
    _clearCache: () => {
        modeCache.clear();
        seenCache.clear();
    },
};
