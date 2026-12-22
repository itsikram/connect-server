// Chats a person took out of their message list ("Delete chat").
//
// One row per (profile, peer) in the `hiddenchats` table, with the moment the
// chat was removed. The chat list leaves that person out for as long as
// nothing newer exists: a message either way, or a connect request. A new
// message therefore brings the row back by itself, and nothing ever has to
// "unhide". The two stay connects; only the owner's own list changes.
//
// The moment is kept as milliseconds since 1970 (BIGINT), not as a DATETIME:
// it is compared with message times in JavaScript, and a raw DATETIME would
// follow the database's time zone.
const { prisma } = require('./db');
const cache = require('./cache');

// Live databases are not migrated automatically; create the table on first use.
let tableReady = null;
const ensureTable = () => {
    if (!tableReady) {
        tableReady = prisma
            .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`hiddenchats\` (
        \`profile\` VARCHAR(32) NOT NULL,
        \`peer\` VARCHAR(32) NOT NULL,
        \`hiddenAt\` BIGINT NOT NULL,
        PRIMARY KEY (\`profile\`, \`peer\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
            .catch((error) => {
                tableReady = null;
                throw error;
            });
    }
    return tableReady;
};

/** Takes `peerId` out of `profileId`'s message list from now on. Throws on failure. */
async function hideChat(profileId, peerId, at = Date.now()) {
    const profile = String(profileId || '');
    const peer = String(peerId || '');
    if (!profile || !peer || profile === peer) throw new Error('profile and peer are required');
    await ensureTable();
    await prisma.$executeRawUnsafe(
        'INSERT INTO `hiddenchats` (`profile`, `peer`, `hiddenAt`) VALUES (?, ?, ?) ' +
            'ON DUPLICATE KEY UPDATE `hiddenAt` = VALUES(`hiddenAt`)',
        profile,
        peer,
        Number(at),
    );
    // A raw write is invisible to the Prisma cache hooks: saved chat lists
    // (tagged with Message) would still show the row.
    cache.invalidateModels(['Message']);
    return Number(at);
}

/**
 * peer id -> moment (ms) for everyone `profileId` removed from the list.
 * A failed lookup answers "nobody": the list is then complete, never empty.
 */
async function hiddenChatsOf(profileId) {
    const profile = String(profileId || '');
    const hidden = new Map();
    if (!profile) return hidden;
    try {
        await ensureTable();
        const rows = await prisma.$queryRawUnsafe(
            'SELECT `peer`, `hiddenAt` FROM `hiddenchats` WHERE `profile` = ?',
            profile,
        );
        (rows || []).forEach((row) => hidden.set(String(row.peer), Number(row.hiddenAt)));
    } catch (error) {
        console.warn('Hidden chats lookup failed:', error?.message || error);
    }
    return hidden;
}

// When a chat list row last changed: its last message, or the connect request.
const rowTime = (contact) =>
    new Date(contact?.messages?.[0]?.timestamp || contact?.request?.at || 0).getTime() || 0;

/** `contacts` without the people removed from the list and silent since then. */
function withoutHidden(contacts, hidden) {
    if (!Array.isArray(contacts) || !hidden || !hidden.size) return contacts;
    return contacts.filter((contact) => {
        const id = contact?.person?._id ?? contact?.person?.id;
        const at = hidden.get(String(id));
        if (at == null || Number.isNaN(at)) return true;
        return rowTime(contact) > at;
    });
}

module.exports = { hideChat, hiddenChatsOf, withoutHidden };
