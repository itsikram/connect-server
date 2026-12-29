// Saved games of Chor Police, Call Break and 8 Ball Pool: one table for each
// game, one row for each table of players. The same as ../carrom/store.js, but
// for up to four seats. A row holds the hidden cards and chits: what is read
// here only goes to ./core.js, which decides who sees what.
//
// Prisma is loaded lazily: the game host also runs without a database (tests,
// or while MySQL is down) and then simply keeps games in memory.
const { ready, isProfileId, isBlockedBetween, blockedAround, loadProfiles } = require("../ludo/store");

/** What people and links call each game. */
const NAMES = {
  police: { title: "Chor Police", route: "chor-police-game" },
  callbreak: { title: "Call Break", route: "call-break-game" },
  pool: { title: "8 Ball Pool", route: "pool-game" },
};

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
// The host, then everybody else who has a seat.
const SEATS = ["hostId", "seat2Id", "seat3Id", "seat4Id"];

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

function createParlorStore(key) {
  const { title, route } = NAMES[key];
  const table = `${key}games`;
  const type = `${key}_invite`;

  // Live databases are not migrated automatically; create the table on first use.
  let tableReady = null;
  const ensureTable = () => {
    if (!tableReady) {
      tableReady = getDb()
        .prisma.$executeRawUnsafe(
          `CREATE TABLE IF NOT EXISTS \`${table}\` (
        \`gameId\` VARCHAR(64) NOT NULL,
        \`hostId\` VARCHAR(32) NOT NULL,
        \`seat2Id\` VARCHAR(32) NULL,
        \`seat3Id\` VARCHAR(32) NULL,
        \`seat4Id\` VARCHAR(32) NULL,
        \`ended\` TINYINT(1) NOT NULL DEFAULT 0,
        \`data\` LONGTEXT NOT NULL,
        \`createdAt\` BIGINT NOT NULL,
        \`updatedAt\` BIGINT NOT NULL,
        ${SEATS.map((column) => `INDEX \`${table}_${column}_idx\`(\`${column}\`, \`ended\`, \`updatedAt\`),`).join("\n        ")}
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

  const loadGame = async (gameId) => {
    if (!ready() || !gameId) return null;
    await ensureTable();
    const rows = await getDb().prisma.$queryRawUnsafe(
      `SELECT * FROM \`${table}\` WHERE \`gameId\` = ? LIMIT 1`,
      String(gameId).slice(0, 64),
    );
    return rows?.[0] ? shape(rows[0]) : null;
  };

  /** record: what core.toRecord() returns. */
  const saveGame = async (record) => {
    if (!ready() || !record?.gameId || !isProfileId(record.host)) return false;
    await ensureTable();
    const others = record.playerProfileIds.filter((id) => id !== record.host);
    const columns = ["gameId", ...SEATS, "ended", "data", "createdAt", "updatedAt"];
    await getDb().prisma.$executeRawUnsafe(
      `INSERT INTO \`${table}\` (${columns.map((column) => `\`${column}\``).join(", ")}) ` +
        `VALUES (${columns.map(() => "?").join(", ")}) ON DUPLICATE KEY UPDATE ` +
        columns
          .filter((column) => column !== "gameId" && column !== "createdAt")
          .map((column) => `\`${column}\` = VALUES(\`${column}\`)`)
          .join(", "),
      String(record.gameId),
      String(record.host),
      others[0] || null,
      others[1] || null,
      others[2] || null,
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
    await getDb().prisma.$executeRawUnsafe(`DELETE FROM \`${table}\` WHERE \`gameId\` = ?`, String(gameId));
    return true;
  };

  const anySeat = SEATS.map((column) => `\`${column}\` = ?`).join(" OR ");

  /** Unfinished games a player has a seat in, newest first. */
  const listGamesForPlayer = async (profileId, { sinceMs = KEEP_LISTED_MS, take = 20 } = {}) => {
    if (!ready() || !isProfileId(profileId)) return [];
    await ensureTable();
    const rows = await getDb().prisma.$queryRawUnsafe(
      `SELECT * FROM \`${table}\` WHERE (${anySeat}) AND \`ended\` = 0 AND \`updatedAt\` >= ? ORDER BY \`updatedAt\` DESC LIMIT ?`,
      ...SEATS.map(() => String(profileId)),
      Date.now() - sinceMs,
      Math.max(1, Math.min(50, Math.trunc(take))),
    );
    return (rows || []).map(shape).filter(Boolean);
  };

  const inviteWhere = (profileId, gameId) => ({
    receiverId: String(profileId),
    type,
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
        game: key,
        title,
        notification: {
          receiverId: String(invite.to),
          title: `${title} Invitation`,
          text: invite.reinvite
            ? `${invite.name} is waiting for you in your ${title} game`
            : `${invite.name} invited you to play ${title}`,
          icon: invite.avatar || null,
          link: `/${route}/${encodeURIComponent(invite.gameId)}`,
          type,
          pushTag: `${key}-invite-${invite.gameId}`,
          data: {
            gameId: invite.gameId,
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
    getDb().prisma.$executeRawUnsafe(`DELETE FROM \`${table}\` WHERE ${anySeat}`, ...SEATS.map(() => String(profileId)));

  return {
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
}

module.exports = { createParlorStore, NAMES };
