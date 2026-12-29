// Saved chess games: one row per game in `chessgames`, so a game can be
// reopened later, from any device, even after a server restart.
//
// Prisma is loaded lazily: the game host also runs without a database (tests,
// or while MySQL is down) and then simply keeps games in memory. Profile
// lookups are the same ones Ludo uses.
const { ready, isProfileId, isBlockedBetween, blockedAround, loadProfiles } = require("../ludo/store");

let dbLib;
const getDb = () => {
  if (dbLib === undefined) {
    try {
      dbLib = require("../../utils/db");
    } catch (_e) {
      dbLib = null;
    }
  }
  return dbLib;
};

const KEEP_LISTED_MS = 30 * 24 * 60 * 60 * 1000;

// Live databases are not migrated automatically; create the table on first use.
let tableReady = null;
const ensureTable = () => {
  if (!tableReady) {
    tableReady = getDb()
      .prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS \`chessgames\` (
        \`gameId\` VARCHAR(64) NOT NULL,
        \`hostId\` VARCHAR(32) NOT NULL,
        \`guestId\` VARCHAR(32) NULL,
        \`ended\` TINYINT(1) NOT NULL DEFAULT 0,
        \`data\` LONGTEXT NOT NULL,
        \`createdAt\` BIGINT NOT NULL,
        \`updatedAt\` BIGINT NOT NULL,
        INDEX \`chessgames_host_idx\`(\`hostId\`, \`ended\`, \`updatedAt\`),
        INDEX \`chessgames_guest_idx\`(\`guestId\`, \`ended\`, \`updatedAt\`),
        PRIMARY KEY (\`gameId\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      )
      .catch((error) => {
        tableReady = null;
        throw error;
      });
  }
  return tableReady;
};

const shape = (row) => {
  let data = null;
  try {
    data = JSON.parse(row.data);
  } catch (_e) {
    return null;
  }
  return {
    gameId: String(row.gameId),
    host: String(row.hostId),
    data,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
};

const loadGame = async (gameId) => {
  if (!ready() || !gameId) return null;
  await ensureTable();
  const rows = await getDb().prisma.$queryRawUnsafe(
    "SELECT * FROM `chessgames` WHERE `gameId` = ? LIMIT 1",
    String(gameId).slice(0, 64),
  );
  return rows?.[0] ? shape(rows[0]) : null;
};

/** record: what core.toRecord() returns. */
const saveGame = async (record) => {
  if (!ready() || !record?.gameId || !isProfileId(record.host)) return false;
  await ensureTable();
  const guest = record.playerProfileIds.find((id) => id !== record.host) || null;
  await getDb().prisma.$executeRawUnsafe(
    "INSERT INTO `chessgames` (`gameId`, `hostId`, `guestId`, `ended`, `data`, `createdAt`, `updatedAt`) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE `hostId` = VALUES(`hostId`), " +
      "`guestId` = VALUES(`guestId`), `ended` = VALUES(`ended`), `data` = VALUES(`data`), " +
      "`updatedAt` = VALUES(`updatedAt`)",
    String(record.gameId),
    String(record.host),
    guest,
    record.ended ? 1 : 0,
    JSON.stringify(record.data),
    Math.trunc(record.createdAt),
    Math.trunc(record.updatedAt),
  );
  return true;
};

const deleteGame = async (gameId) => {
  if (!ready() || !gameId) return false;
  await ensureTable();
  await getDb().prisma.$executeRawUnsafe("DELETE FROM `chessgames` WHERE `gameId` = ?", String(gameId));
  return true;
};

/** Unfinished games a player has a seat in, newest first. */
const listGamesForPlayer = async (profileId, { sinceMs = KEEP_LISTED_MS, take = 20 } = {}) => {
  if (!ready() || !isProfileId(profileId)) return [];
  await ensureTable();
  const pid = String(profileId);
  const rows = await getDb().prisma.$queryRawUnsafe(
    "SELECT * FROM `chessgames` WHERE (`hostId` = ? OR `guestId` = ?) AND `ended` = 0 AND `updatedAt` >= ? " +
      "ORDER BY `updatedAt` DESC LIMIT ?",
    pid,
    pid,
    Date.now() - sinceMs,
    Math.max(1, Math.min(50, Math.trunc(take))),
  );
  return (rows || []).map(shape).filter(Boolean);
};

const inviteWhere = (profileId, gameId) => ({
  receiverId: String(profileId),
  type: "chess_invite",
  data: { path: "$.gameId", equals: String(gameId) },
});

// Bell entry, push and inbox message for an invitation (see inviteFor in ./core.js).
const notifyInvite = async (io, invite) => {
  if (!ready() || !isProfileId(invite?.to)) return;
  try {
    const { announceInvite } = require("../rooms/invitation");
    // One open invite per game in the bell: drop the previous one first.
    await getDb().prisma.notification.deleteMany({ where: inviteWhere(invite.to, invite.gameId) });
    await announceInvite(io, {
      game: "chess",
      title: "Chess",
      notification: {
        receiverId: String(invite.to),
        title: "Chess Invitation",
        text: invite.reinvite
          ? `${invite.name} is waiting for you in your Chess game`
          : `${invite.name} invited you to play Chess`,
        icon: invite.avatar || null,
        link: `/chess-game/${encodeURIComponent(invite.gameId)}`,
        type: "chess_invite",
        pushTag: `chess-invite-${invite.gameId}`,
        data: {
          gameId: invite.gameId,
          color: invite.color,
          inviterId: invite.by,
          inviterName: invite.name,
          inviterAvatar: invite.avatar,
          by: invite.by,
          name: invite.name,
          avatar: invite.avatar,
          reinvite: invite.reinvite,
          inviteId: invite.inviteId,
        },
      },
    });
  } catch (_e) {
    // The live socket invite already went out; the rest is a bonus.
  }
};

// Invite resolved (accepted, declined or withdrawn): clear it from the bell.
const clearInviteNotifications = async (profileId, gameId) => {
  if (!ready() || !isProfileId(profileId) || !gameId) return;
  try {
    await getDb().prisma.notification.deleteMany({ where: inviteWhere(profileId, gameId) });
  } catch (_e) {}
};

/** For utils/deleteUserData.js: the statement that removes a deleted person's games. */
const deletesForProfile = (profileId) =>
  getDb().prisma.$executeRaw`DELETE FROM chessgames WHERE hostId = ${String(profileId)} OR guestId = ${String(profileId)}`;

module.exports = {
  ready,
  ensureTable,
  isProfileId,
  isBlockedBetween,
  blockedAround,
  loadGame,
  saveGame,
  deleteGame,
  listGamesForPlayer,
  loadProfiles,
  notifyInvite,
  clearInviteNotifications,
  deletesForProfile,
};
