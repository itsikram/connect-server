// How much of each video a person watched.
//
// One row per (person, video) in the `watchviews` table: the longest they
// played it, how far through they got, and how many times. The video feed
// reads it two ways: a video already watched is shown lower next time, and
// what someone watches to the end (or leaves in the first seconds) says what
// they want to see, the way reactions do for posts.
//
// Not a cache tag anywhere on purpose: it is written on every video played,
// and would otherwise drop every cached feed all day.
const { prisma } = require('../../utils/db');

const MAX_SECONDS = 6 * 3600;
const HISTORY = 300;

// Live databases are not migrated automatically; create the table on first use.
// Matches what `prisma db push` generates for the WatchView model.
let tableReady = null;
const ensureTable = () => {
    if (!tableReady) {
        tableReady = prisma
            .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`watchviews\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`watch\` VARCHAR(32) NOT NULL,
        \`profile\` VARCHAR(32) NOT NULL,
        \`seconds\` INTEGER NOT NULL DEFAULT 0,
        \`percent\` INTEGER NOT NULL DEFAULT 0,
        \`plays\` INTEGER NOT NULL DEFAULT 1,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL,
        UNIQUE INDEX \`watchviews_profile_watch_key\`(\`profile\`, \`watch\`),
        INDEX \`watchviews_watch_idx\`(\`watch\`),
        INDEX \`watchviews_profile_updatedAt_idx\`(\`profile\`, \`updatedAt\`),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
            .catch((error) => {
                tableReady = null;
                throw error;
            });
    }
    return tableReady;
};

const whole = (value, max) => Math.max(0, Math.min(max, Math.round(Number(value) || 0)));

/** What a player reported -> a clean { watchId, seconds, percent }, or null. */
const cleanView = (view) => {
    if (!view || typeof view !== 'object') return null;
    const seconds = whole(view.seconds, MAX_SECONDS);
    const percent = whole(view.percent, 100);
    if (!view.watchId || (!seconds && !percent)) return null;
    return { watchId: String(view.watchId), seconds, percent };
};

// What a view says about the video. "watched": most of it, or a good while.
// "skipped": left in the first seconds. Anything between says nothing.
const WATCHED_PERCENT = 60;
const WATCHED_SECONDS = 20;
const SKIPPED_SECONDS = 3;
const SKIPPED_PERCENT = 20;
const verdictOf = ({ seconds = 0, percent = 0 } = {}) => {
    if (percent >= WATCHED_PERCENT || seconds >= WATCHED_SECONDS) return 'watched';
    if (seconds < SKIPPED_SECONDS && percent < SKIPPED_PERCENT) return 'skipped';
    return null;
};

/**
 * Records views for one person. Each video keeps its best numbers, so a short
 * second look never erases a full first watch. Returns how many rows changed
 * what the feed knows (a new view, or a view that became "watched").
 */
const recordViews = async (profileId, views) => {
    const profile = String(profileId);
    const best = new Map();
    for (const view of views) {
        const before = best.get(view.watchId);
        best.set(view.watchId, {
            watchId: view.watchId,
            seconds: Math.max(before?.seconds || 0, view.seconds),
            percent: Math.max(before?.percent || 0, view.percent),
        });
    }
    if (!best.size) return 0;
    await ensureTable();
    const rows = await prisma.watchView.findMany({
        where: { profile, watch: { in: [...best.keys()] } },
        select: { id: true, watch: true, seconds: true, percent: true, plays: true },
    });
    const old = new Map(rows.map((row) => [row.watch, row]));

    let changed = 0;
    const fresh = [];
    for (const view of best.values()) {
        const row = old.get(view.watchId);
        if (!row) {
            fresh.push({ watch: view.watchId, profile, seconds: view.seconds, percent: view.percent, plays: 1, updatedAt: new Date() });
            changed += 1;
            continue;
        }
        const next = { seconds: Math.max(row.seconds, view.seconds), percent: Math.max(row.percent, view.percent) };
        if (verdictOf(next) !== verdictOf(row)) changed += 1;
        await prisma.watchView.update({ where: { id: row.id }, data: { ...next, plays: row.plays + 1 }, select: { id: true } });
    }
    if (fresh.length) await prisma.watchView.createMany({ data: fresh, skipDuplicates: true });
    return changed;
};

/** This person's views of `watchIds`: Map(watch id -> { seconds, percent, at }). */
const viewsOf = async (profileId, watchIds) => {
    if (!watchIds.length) return new Map();
    await ensureTable();
    const rows = await prisma.watchView.findMany({
        where: { profile: String(profileId), watch: { in: watchIds } },
        select: { watch: true, seconds: true, percent: true, updatedAt: true },
    });
    return new Map(rows.map((row) => [row.watch, { seconds: row.seconds, percent: row.percent, at: new Date(row.updatedAt).getTime() }]));
};

/** The videos a person played lately, newest first, for learning their taste. */
const recentViews = async (profileId, take = HISTORY) => {
    await ensureTable();
    return prisma.watchView.findMany({
        where: { profile: String(profileId) },
        orderBy: { updatedAt: 'desc' },
        take,
        select: { watch: true, seconds: true, percent: true, updatedAt: true },
    });
};

/** Prisma delete for an account being removed (run after ensureTable()). */
const deletesForProfile = (profileId, watchIds = []) =>
    prisma.watchView.deleteMany({
        where: { OR: [{ profile: String(profileId) }, ...(watchIds.length ? [{ watch: { in: watchIds.map(String) } }] : [])] },
    });

/** Forgets every view of a video that was deleted. Never throws. */
const forgetWatch = (watchId) =>
    ensureTable()
        .then(() => prisma.watchView.deleteMany({ where: { watch: String(watchId) } }))
        .catch(() => null);

module.exports = { ensureTable, cleanView, verdictOf, recordViews, viewsOf, recentViews, deletesForProfile, forgetWatch };
