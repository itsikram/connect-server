// Walkie-talkie: who has joined a walkie-talkie with whom before, and whether
// later sessions from that person join by themselves ("Auto join").
//
// One row per (profile, peer) in the `walkiejoins` table, written only by
// `profile`'s own choice: opening the walkie-talkie with `peer`, tapping Join
// on their invite, or the Auto join switch. The other side can never set it.
//   autoJoin 1  sessions `peer` starts join by themselves on `profile`'s side
//   autoJoin 0  `profile` switched it off: they are asked each time again
const crypto = require('crypto');
const { prisma } = require('./db');

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 5000;
// "profile:peer" -> { on: boolean|null, at }   (null: no row yet)
const cache = new Map();

const keyOf = (profile, peer) => `${profile}:${peer}`;
const remember = (profile, peer, on) => {
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(keyOf(profile, peer), { on, at: Date.now() });
};
const newId = () => crypto.randomBytes(16).toString('hex');

// Live databases are not migrated automatically; create the table on first use.
let tableReady = null;
const ensureTable = () => {
    if (!tableReady) {
        tableReady = prisma
            .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`walkiejoins\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`profile\` VARCHAR(32) NOT NULL,
        \`peer\` VARCHAR(32) NOT NULL,
        \`autoJoin\` TINYINT(1) NOT NULL DEFAULT 1,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        UNIQUE INDEX \`walkiejoins_profile_peer_key\`(\`profile\`, \`peer\`),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
            .catch((error) => {
                tableReady = null;
                throw error;
            });
    }
    return tableReady;
};

/** null: never joined with them; true / false: the Auto join switch. */
async function getAutoJoin(profile, peer) {
    const p = String(profile);
    const q = String(peer);
    const hit = cache.get(keyOf(p, q));
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.on;
    await ensureTable();
    const rows = await prisma.$queryRawUnsafe(
        'SELECT `autoJoin` FROM `walkiejoins` WHERE `profile` = ? AND `peer` = ? LIMIT 1', p, q,
    );
    const on = rows && rows.length ? Number(rows[0].autoJoin) === 1 : null;
    remember(p, q, on);
    return on;
}

/** True only when `profile` joined with `peer` before and left Auto join on. */
async function isAutoJoin(profile, peer) {
    try {
        return (await getAutoJoin(profile, peer)) === true;
    } catch (_) {
        return false; // when unsure, ask
    }
}

/**
 * `profile` chose to join a walkie-talkie with `peer`. The first time turns
 * Auto join on; a switch they turned off later stays off.
 * @returns the Auto join setting afterwards
 */
async function rememberJoin(profile, peer) {
    const p = String(profile);
    const q = String(peer);
    const before = await getAutoJoin(p, q);
    if (before !== null) return before;
    await prisma.$executeRawUnsafe(
        'INSERT IGNORE INTO `walkiejoins` (`id`, `profile`, `peer`, `autoJoin`) VALUES (?, ?, ?, 1)', newId(), p, q,
    );
    cache.delete(keyOf(p, q));
    return (await getAutoJoin(p, q)) === true;
}

/** The Auto join switch. */
async function setAutoJoin(profile, peer, on) {
    const p = String(profile);
    const q = String(peer);
    await ensureTable();
    await prisma.$executeRawUnsafe(
        'INSERT INTO `walkiejoins` (`id`, `profile`, `peer`, `autoJoin`) VALUES (?, ?, ?, ?) '
        + 'ON DUPLICATE KEY UPDATE `autoJoin` = VALUES(`autoJoin`), `updatedAt` = CURRENT_TIMESTAMP(3)',
        newId(), p, q, on ? 1 : 0,
    );
    remember(p, q, Boolean(on));
    return Boolean(on);
}

module.exports = { getAutoJoin, isAutoJoin, rememberJoin, setAutoJoin, _cache: cache };
