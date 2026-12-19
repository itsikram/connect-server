// The official Connect account is a connect of every profile by default: new
// profiles get it at sign-up, existing ones from the worker below, and nobody
// has to send it a request.
//
// Each profile is given the connection once. `officialconnects` remembers who
// already had it, so someone who disconnects is not connected again. They can
// come back with the normal Connect button, which connects at once.
//
// Being everyone's connect must not open anything up, so the official account
// - is never the "connect in common" for connects-of-connects privacy,
// - has a connect list that reads as empty (it would name every user), which
//   also keeps Connects-only posts and live locations away from it,
// - does not count as a friend when the feed is ranked.
const { prisma } = require("./db");
const cache = require("./cache");
const { ensureOfficialAccount } = require("./connectOfficialAccount");

const OFFICIAL_TTL_MS = 10 * 60 * 1000;
const SYNC_INTERVAL_MS = 15 * 60 * 1000;
const SYNC_CHUNK = 200;

/** Set of official profile ids. */
const officialIds = () =>
  cache.wrap("official:ids", OFFICIAL_TTL_MS, [], async () =>
    new Set(
      (await prisma.profile.findMany({ where: { isOfficial: true }, select: { id: true } })).map((row) => String(row.id)),
    ),
  );

/** A list of profile ids with the official account left out. */
const withoutOfficial = async (ids) => {
  if (!ids?.length) return [];
  const official = await officialIds();
  return ids.filter((id) => !official.has(String(id)));
};

// Live databases are not migrated automatically; create the table on first use.
// Matches what `prisma db push` generates for the OfficialConnect model.
let tableReady = null;
const ensureTable = () => {
  if (!tableReady) {
    tableReady = prisma
      .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`officialconnects\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
      .catch((error) => {
        tableReady = null;
        throw error;
      });
  }
  return tableReady;
};

/**
 * Connects these profiles with the official account, both ways, and settles
 * any request waiting between them. Pairs where one side blocked the other
 * are left apart. Returns the ids that are now connected.
 */
const connectWithOfficial = async (profileIds) => {
  const official = String((await ensureOfficialAccount()).id);
  const ids = [...new Set(profileIds.map(String))].filter((id) => id !== official);
  if (!ids.length) return [];
  await ensureTable();

  const blocks = await prisma.block.findMany({
    where: { OR: [{ profile: { in: ids }, blocked: official }, { profile: official, blocked: { in: ids } }] },
    select: { profile: true, blocked: true },
  });
  const apart = new Set(blocks.flatMap((row) => [String(row.profile), String(row.blocked)]));
  const joining = ids.filter((id) => !apart.has(id));

  if (joining.length) {
    await prisma.profileConnect.createMany({
      data: joining.flatMap((id) => [
        { profile: id, connect: official },
        { profile: official, connect: id },
      ]),
      skipDuplicates: true,
    });
    await prisma.connectRequest.deleteMany({
      where: {
        OR: [
          { profile: official, requester: { in: joining } },
          { profile: { in: joining }, requester: official },
        ],
      },
    });
  }
  // Last, so a run that stopped half way is picked up again.
  await prisma.officialConnect.createMany({ data: ids.map((id) => ({ id })), skipDuplicates: true });
  return joining;
};

/** For sign-up: a fault here must not cost anyone their account (the worker retries). */
const connectNewProfile = async (profileId) => {
  try {
    await connectWithOfficial([profileId]);
  } catch (error) {
    console.error("[official-connect] new profile not connected yet:", error?.message || error);
  }
};

/** Connects every profile that never had the official account as a connect. */
const connectEveryone = async () => {
  await ensureTable();
  const [profiles, given] = await Promise.all([
    prisma.profile.findMany({ where: { isOfficial: false }, select: { id: true } }),
    prisma.officialConnect.findMany({ select: { id: true } }),
  ]);
  const had = new Set(given.map((row) => String(row.id)));
  const waiting = profiles.map((row) => String(row.id)).filter((id) => !had.has(id));
  let connected = 0;
  for (let i = 0; i < waiting.length; i += SYNC_CHUNK) {
    connected += (await connectWithOfficial(waiting.slice(i, i + SYNC_CHUNK))).length;
  }
  if (connected) console.log(`[official-connect] connected ${connected} profiles`);
  return connected;
};

let workerInterval = null;
let isRunning = false;

const tick = async () => {
  if (isRunning) return;
  isRunning = true;
  try {
    await connectEveryone();
  } catch (error) {
    console.error("[official-connect] sync failed:", error?.message || error);
  } finally {
    isRunning = false;
  }
};

const startOfficialConnectWorker = () => {
  if (workerInterval) return;
  tick();
  workerInterval = setInterval(tick, SYNC_INTERVAL_MS);
  workerInterval.unref?.();
};

module.exports = {
  officialIds,
  withoutOfficial,
  ensureTable,
  connectWithOfficial,
  connectNewProfile,
  connectEveryone,
  startOfficialConnectWorker,
};
