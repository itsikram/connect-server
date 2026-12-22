// Call recording: what to do when someone in a call asks to record it.
//
//   'ask'      (default) the request is shown: "<name> wants to record this call"
//   'decline'  the server says no by itself; nothing is shown
//
// One row per profile in the `callrecordingprefs` table. Recordings themselves
// never reach the server (they stay on the recorder's device), so this
// setting is all the server keeps about call recording.
const { prisma } = require('./db');

const MODES = new Set(['ask', 'decline']);
const DEFAULT_MODE = 'ask';
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 5000;
// profile -> { mode, at }
const cache = new Map();

const normalizeMode = (value) => {
    const mode = String(value || '').trim().toLowerCase();
    return MODES.has(mode) ? mode : null;
};

const remember = (profile, mode) => {
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(profile, { mode, at: Date.now() });
};

// Live databases are not migrated automatically; create the table on first use.
let tableReady = null;
const ensureTable = () => {
    if (!tableReady) {
        tableReady = prisma
            .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`callrecordingprefs\` (
        \`profile\` VARCHAR(32) NOT NULL,
        \`mode\` VARCHAR(16) NOT NULL DEFAULT 'ask',
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`profile\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
            .catch((error) => {
                tableReady = null;
                throw error;
            });
    }
    return tableReady;
};

/** 'ask' or 'decline'. A failed lookup answers 'ask' (the person can still say no). */
async function getRecordingMode(profileId) {
    const profile = String(profileId || '');
    if (!profile) return DEFAULT_MODE;
    const hit = cache.get(profile);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.mode;
    try {
        await ensureTable();
        const rows = await prisma.$queryRawUnsafe(
            'SELECT `mode` FROM `callrecordingprefs` WHERE `profile` = ? LIMIT 1', profile,
        );
        const mode = normalizeMode(rows && rows[0] && rows[0].mode) || DEFAULT_MODE;
        remember(profile, mode);
        return mode;
    } catch (error) {
        console.warn('Call recording setting lookup failed:', error?.message || error);
        return DEFAULT_MODE;
    }
}

/** Saves `profile`'s choice. Throws on a value other than 'ask' / 'decline'. */
async function setRecordingMode(profileId, value) {
    const profile = String(profileId || '');
    const mode = normalizeMode(value);
    if (!profile) throw new Error('profile is required');
    if (!mode) {
        const error = new Error('Invalid choice. Use ask or decline');
        error.status = 400;
        throw error;
    }
    await ensureTable();
    await prisma.$executeRawUnsafe(
        'INSERT INTO `callrecordingprefs` (`profile`, `mode`, `updatedAt`) VALUES (?, ?, CURRENT_TIMESTAMP(3)) ' +
            'ON DUPLICATE KEY UPDATE `mode` = VALUES(`mode`), `updatedAt` = CURRENT_TIMESTAMP(3)',
        profile,
        mode,
    );
    remember(profile, mode);
    return mode;
}

module.exports = {
    getRecordingMode,
    setRecordingMode,
    normalizeMode,
    DEFAULT_MODE,
    // Tests only.
    _clearCache: () => cache.clear(),
};
