// Room IDs: a short number for a game that waits for players, so that somebody
// far away can type it and take a seat. One list for all games: an ID typed in
// the Ludo menu also finds a chess game. A room may have a password, of which
// only a hash is kept.
//
// The games themselves live elsewhere (../ludo/host.js, ../chess/host.js ...):
// a row here only says which game an ID stands for. Without a database (tests)
// the rooms are kept in memory.
const crypto = require("crypto");
const { promisify } = require("util");
const { ready, isProfileId } = require("../ludo/store");

const scrypt = promisify(crypto.scrypt);

const CODE_LENGTH = 8;
const PASSWORD = { min: 4, max: 32 };
const DAY_MS = 24 * 60 * 60 * 1000;
// Nobody waits this long. Rows go earlier when their game is gone.
const KEEP_MS = 30 * DAY_MS;
const MAX_REMEMBERED = 5000;

const str = (value) => (value == null ? "" : String(value));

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

const DIGITS = "০১২৩৪৫৬৭৮৯";
/** The ID somebody typed or pasted, or "": spaces and dashes don't matter, and Bangla digits count too. */
const codeOf = (value) => {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const digits = String(value)
    .slice(0, 40)
    .replace(/[০-৯]/g, (digit) => String(DIGITS.indexOf(digit)))
    .replace(/[\s-]/g, "");
  return /^\d+$/.test(digits) && digits.length === CODE_LENGTH ? digits : "";
};

/** The same password typed on another keyboard is the same password. "" for none, null for one that can't be used. */
const passwordOf = (value) => {
  if (value == null || value === "") return "";
  if (typeof value !== "string") return null;
  const text = value.normalize("NFKC").trim();
  if (!text) return "";
  return text.length >= PASSWORD.min && text.length <= PASSWORD.max ? text : null;
};

// Light on purpose: the server answers players with the same processor, and
// guessing is stopped by counting the tries (./withRooms.js).
const hashOf = async (password, salt) => (await scrypt(password, salt, 32, { N: 4096 })).toString("hex");

const seal = async (password) => {
  const salt = crypto.randomBytes(12).toString("hex");
  return `${salt}:${await hashOf(password, salt)}`;
};

const matches = async (secret, password) => {
  const [salt, hash] = str(secret).split(":");
  if (!salt || !hash || !password) return false;
  const typed = Buffer.from(await hashOf(password, salt));
  const kept = Buffer.from(hash);
  return typed.length === kept.length && crypto.timingSafeEqual(typed, kept);
};

const newCode = () => String(crypto.randomInt(10 ** (CODE_LENGTH - 1), 10 ** CODE_LENGTH));

// ---------------------------------------------------------------- the database

const TABLE = "gamerooms";

const createDatabase = () => {
  // Live databases are not migrated automatically; create the table on first use.
  let tableReady = null;
  let cleanedAt = 0;
  const run = (sql, ...values) => getDb().prisma.$executeRawUnsafe(sql, ...values);
  const read = async (sql, ...values) => {
    const rows = await getDb().prisma.$queryRawUnsafe(sql, ...values);
    const row = rows?.[0];
    return row
      ? { code: str(row.code), game: str(row.game), gameId: str(row.gameId), hostId: str(row.hostId), secret: row.secret ? str(row.secret) : null }
      : null;
  };
  const ensureTable = () => {
    if (!tableReady) {
      tableReady = run(`CREATE TABLE IF NOT EXISTS \`${TABLE}\` (
        \`code\` VARCHAR(16) NOT NULL,
        \`game\` VARCHAR(16) NOT NULL,
        \`gameId\` VARCHAR(64) NOT NULL,
        \`hostId\` VARCHAR(32) NOT NULL,
        \`secret\` VARCHAR(160) NULL,
        \`createdAt\` BIGINT NOT NULL,
        UNIQUE INDEX \`${TABLE}_game_key\`(\`game\`, \`gameId\`),
        INDEX \`${TABLE}_host_idx\`(\`hostId\`),
        INDEX \`${TABLE}_created_idx\`(\`createdAt\`),
        PRIMARY KEY (\`code\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`).catch((error) => {
        tableReady = null;
        throw error;
      });
    }
    return tableReady;
  };
  return {
    ready,
    ensureTable,
    byCode: async (code) => {
      await ensureTable();
      return read(`SELECT * FROM \`${TABLE}\` WHERE \`code\` = ? LIMIT 1`, code);
    },
    byGame: async (game, gameId) => {
      await ensureTable();
      return read(`SELECT * FROM \`${TABLE}\` WHERE \`game\` = ? AND \`gameId\` = ? LIMIT 1`, game, gameId);
    },
    /** true when the row is in; false when the ID or the game has one already. */
    add: async (row, at) => {
      await ensureTable();
      if (at - cleanedAt > DAY_MS / 4) {
        cleanedAt = at;
        run(`DELETE FROM \`${TABLE}\` WHERE \`createdAt\` < ?`, at - KEEP_MS).catch(() => {});
      }
      const added = await run(
        `INSERT IGNORE INTO \`${TABLE}\` (\`code\`, \`game\`, \`gameId\`, \`hostId\`, \`secret\`, \`createdAt\`) VALUES (?, ?, ?, ?, NULL, ?)`,
        row.code,
        row.game,
        row.gameId,
        row.hostId,
        at,
      );
      return Number(added) > 0;
    },
    setSecret: async (row) => {
      await ensureTable();
      await run(`UPDATE \`${TABLE}\` SET \`secret\` = ? WHERE \`code\` = ?`, row.secret, row.code);
    },
    remove: async (code) => {
      await ensureTable();
      await run(`DELETE FROM \`${TABLE}\` WHERE \`code\` = ?`, code);
    },
    deletesForProfile: (profileId) => run(`DELETE FROM \`${TABLE}\` WHERE \`hostId\` = ?`, str(profileId)),
  };
};

// -------------------------------------------------------------------- the list

function createRegistry({ database = createDatabase(), now = () => Date.now(), makeCode = newCode } = {}) {
  // What the server that runs a game knows of its room; null: it has none.
  // Without a database this is all there is.
  const known = new Map(); // game and id -> row or null
  const keyOf = (game, gameId) => `${game}:${gameId}`;
  const remember = (key, row) => {
    known.delete(key);
    known.set(key, row);
    if (known.size > MAX_REMEMBERED) known.delete(known.keys().next().value);
    return row;
  };
  const stored = () => database.ready();

  /** The room of a game, or null. */
  const byGame = async (game, gameId) => {
    const key = keyOf(game, gameId);
    if (known.has(key)) return known.get(key);
    // Not remembered while the database is away: the room, and its password, may be in there.
    if (!stored()) return null;
    return remember(key, await database.byGame(game, gameId));
  };

  /** The room with this ID, or null. Another server may run its game, so the database is asked. */
  const byCode = async (code) => {
    if (stored()) return database.byCode(code);
    return [...known.values()].find((row) => row && row.code === code) || null;
  };

  const opening = new Map(); // game and id -> Promise: two players ask at the same moment
  const makeRoom = async (game, gameId, hostId) => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const row = { code: makeCode(), game, gameId, hostId: str(hostId), secret: null };
      if (!stored() || !isProfileId(row.hostId)) {
        if ([...known.values()].some((other) => other && other.code === row.code)) continue;
        return remember(keyOf(game, gameId), row);
      }
      if (await database.add(row, now())) return remember(keyOf(game, gameId), row);
      // Somebody else has this ID, or the game got its room a moment ago.
      const there = await database.byGame(game, gameId);
      if (there) return remember(keyOf(game, gameId), there);
    }
    throw new Error("no free room id");
  };

  /** The room of a game; it gets one now if it has none. */
  const open = async (game, gameId, hostId) => {
    const there = await byGame(game, gameId);
    if (there) return there;
    const key = keyOf(game, gameId);
    if (!opening.has(key)) opening.set(key, makeRoom(game, gameId, hostId).finally(() => opening.delete(key)));
    return opening.get(key);
  };

  /** Sets the password of a room, or takes it away ("" ). */
  const setPassword = async (row, password) => {
    const next = { ...row, secret: password ? await seal(password) : null };
    if (stored()) await database.setSecret(next);
    return remember(keyOf(row.game, row.gameId), next);
  };

  /** The game is gone: so is its room. */
  const drop = async (row) => {
    known.delete(keyOf(row.game, row.gameId));
    if (stored()) await database.remove(row.code);
  };

  return {
    byGame,
    byCode,
    open,
    setPassword,
    drop,
    ensureTable: () => database.ensureTable(),
    deletesForProfile: (profileId) => database.deletesForProfile(profileId),
  };
}

let shared = null;
/** The one list of this server. */
const sharedRegistry = () => {
  if (!shared) shared = createRegistry();
  return shared;
};

module.exports = { createRegistry, createDatabase, sharedRegistry, codeOf, passwordOf, matches, CODE_LENGTH, PASSWORD };
