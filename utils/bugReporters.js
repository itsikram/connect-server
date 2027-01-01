// Who gets the bug button (Menu > Bug reports) on the website and in the app:
// the people listed in Admin > Settings > Bug button. Everyone else sees
// nothing of it.
//
// `bugreporters` keeps a row for someone who was taken off the list too
// (allowed = 0), so the first people below are never put back by a restart.
const { prisma } = require("./db");

// On the list from the start.
const FIRST_PEOPLE = ["67bf1e4009395add03e1e234", "68ba47a03c9a326dacbc2f80"];
const CACHE_MS = 30 * 1000;

// Live databases are not migrated automatically; create the table on first use.
let tableReady = null;
const ensureTable = () => {
  if (!tableReady) {
    tableReady = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`bugreporters\` (
        \`profile\` VARCHAR(32) NOT NULL,
        \`allowed\` TINYINT(1) NOT NULL DEFAULT 1,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`profile\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      for (const id of FIRST_PEOPLE) {
        await prisma.$executeRawUnsafe("INSERT IGNORE INTO `bugreporters` (`profile`, `allowed`) VALUES (?, 1)", id);
      }
    })().catch((error) => {
      tableReady = null;
      throw error;
    });
  }
  return tableReady;
};

let cached = null;

/** Profile ids on the list, the longest there first. */
const allowedIds = async () => {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.ids;
  await ensureTable();
  const rows = await prisma.$queryRawUnsafe(
    "SELECT `profile` FROM `bugreporters` WHERE `allowed` = 1 ORDER BY `createdAt`, `profile`",
  );
  const ids = rows.map((row) => String(row.profile));
  cached = { at: Date.now(), ids };
  return ids;
};

const isAllowed = async (profileId) => (await allowedIds()).includes(String(profileId || ""));

const setAllowed = async (profileId, allowed) => {
  await ensureTable();
  await prisma.$executeRawUnsafe(
    "INSERT INTO `bugreporters` (`profile`, `allowed`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `allowed` = VALUES(`allowed`)",
    String(profileId),
    allowed ? 1 : 0,
  );
  cached = null;
};

module.exports = { allowedIds, isAllowed, setAllowed, FIRST_PEOPLE };
