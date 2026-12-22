// What each person told the home feed: posts to see more or fewer of, people
// snoozed for a while, topics picked, and the order they want.
//
// One row per (person, kind, target) in the `feedfeedback` table:
//   kind "post"    target = post id      value  1 show more, -1 hidden
//   kind "watch"   target = video id     value  1 show more, -1 hidden
//   kind "author"  target = profile id   value -1 snoozed until expiresAt
//   kind "topic"   target = topic key    value  1 picked in Settings
//   kind "setting" target = "order"      value  1 newest first
const { prisma } = require('../../utils/db');
const cache = require('../../utils/cache');
const { isTopic } = require('./topics');

const PREFS_TTL_MS = 5 * 60 * 1000;
const PREFS_TAGS = ['FeedFeedback'];
/** Oldest hidden posts are forgotten beyond this many. */
const MAX_POST_ROWS = 500;
const SNOOZE_DAYS = 30;
const DAY_MS = 86400000;

// Live databases are not migrated automatically; create the table on first use.
// Matches what `prisma db push` generates for the FeedFeedback model.
let tableReady = null;
const ensureTable = () => {
    if (!tableReady) {
        tableReady = prisma
            .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`feedfeedback\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`profile\` VARCHAR(32) NOT NULL,
        \`kind\` VARCHAR(16) NOT NULL,
        \`target\` VARCHAR(64) NOT NULL,
        \`value\` INTEGER NOT NULL DEFAULT 0,
        \`expiresAt\` DATETIME(3) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL,
        UNIQUE INDEX \`feedfeedback_profile_kind_target_key\`(\`profile\`, \`kind\`, \`target\`),
        INDEX \`feedfeedback_kind_target_idx\`(\`kind\`, \`target\`),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
            .catch((error) => {
                tableReady = null;
                throw error;
            });
    }
    return tableReady;
};

const emptyPrefs = () => ({
    hidden: new Map(), // post id -> when hidden
    liked: new Map(), // post id -> when "show more" was chosen
    watchHidden: new Map(), // video id -> when hidden
    watchLiked: new Map(), // video id -> when "show more" was chosen
    snoozed: new Map(), // author id -> Date the snooze ends
    topics: new Set(), // picked topic keys
    order: 'ranked',
});

/** Rows -> the shape the feed reads. Snoozes that have run out are ignored. */
const shapePrefs = (rows, now = Date.now()) => {
    const prefs = emptyPrefs();
    for (const row of rows) {
        if (row.kind === 'post') {
            if (row.value > 0) prefs.liked.set(row.target, new Date(row.updatedAt || row.createdAt).getTime());
            else if (row.value < 0) prefs.hidden.set(row.target, new Date(row.updatedAt || row.createdAt).getTime());
        } else if (row.kind === 'watch') {
            if (row.value > 0) prefs.watchLiked.set(row.target, new Date(row.updatedAt || row.createdAt).getTime());
            else if (row.value < 0) prefs.watchHidden.set(row.target, new Date(row.updatedAt || row.createdAt).getTime());
        } else if (row.kind === 'author') {
            const until = row.expiresAt ? new Date(row.expiresAt).getTime() : 0;
            if (row.value < 0 && until > now) prefs.snoozed.set(row.target, new Date(until));
        } else if (row.kind === 'topic') {
            if (row.value > 0 && isTopic(row.target)) prefs.topics.add(row.target);
        } else if (row.kind === 'setting' && row.target === 'order') {
            prefs.order = row.value === 1 ? 'recent' : 'ranked';
        }
    }
    return prefs;
};

/** One person's feed choices. Cached; any change to the table drops the copy. */
const loadPrefs = async (profileId) => {
    const profile = String(profileId);
    const rows = await cache.wrap(`feedprefs:${profile}`, PREFS_TTL_MS, PREFS_TAGS, async () => {
        await ensureTable();
        return prisma.feedFeedback.findMany({
            where: { profile },
            select: { kind: true, target: true, value: true, expiresAt: true, createdAt: true, updatedAt: true },
        });
    });
    return shapePrefs(rows);
};

const put = async (profile, kind, target, data) => {
    await ensureTable();
    return prisma.feedFeedback.upsert({
        where: { profile_kind_target: { profile, kind, target } },
        update: data,
        create: { profile, kind, target, ...data },
        select: { id: true },
    });
};

const drop = async (profile, kind, target) => {
    await ensureTable();
    const { count } = await prisma.feedFeedback.deleteMany({ where: { profile, kind, target } });
    return count;
};

const setContentFeedback = async (kind, profileId, targetId, value) => {
    const profile = String(profileId);
    const target = String(targetId);
    if (!value) return drop(profile, kind, target);
    await put(profile, kind, target, { value: value > 0 ? 1 : -1, expiresAt: null });
    const rows = await prisma.feedFeedback.findMany({
        where: { profile, kind },
        orderBy: { updatedAt: 'desc' },
        skip: MAX_POST_ROWS,
        select: { id: true },
    });
    if (rows.length) await prisma.feedFeedback.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
    return 1;
};

/** value: 1 = show more like this, -1 = hide and show fewer, 0 = forget. */
const setPostFeedback = (profileId, postId, value) => setContentFeedback('post', profileId, postId, value);
/** The same for a video in the video feed. */
const setWatchFeedback = (profileId, watchId, value) => setContentFeedback('watch', profileId, watchId, value);

/** Keeps a person's posts out of the feed for 30 days; returns when it ends. */
const snoozeAuthor = async (profileId, authorId, days = SNOOZE_DAYS) => {
    const expiresAt = new Date(Date.now() + days * DAY_MS);
    await put(String(profileId), 'author', String(authorId), { value: -1, expiresAt });
    return expiresAt;
};

const unsnoozeAuthor = (profileId, authorId) => drop(String(profileId), 'author', String(authorId));

/** Replaces the picked topics with `keys` (unknown keys are ignored). */
const setTopics = async (profileId, keys) => {
    const profile = String(profileId);
    const wanted = [...new Set((Array.isArray(keys) ? keys : []).map(String).filter(isTopic))];
    await ensureTable();
    await prisma.feedFeedback.deleteMany({
        where: { profile, kind: 'topic', ...(wanted.length ? { target: { notIn: wanted } } : {}) },
    });
    for (const key of wanted) await put(profile, 'topic', key, { value: 1, expiresAt: null });
    return wanted;
};

const setOrder = async (profileId, order) => {
    const value = order === 'recent' ? 1 : 0;
    await put(String(profileId), 'setting', 'order', { value, expiresAt: null });
    return value ? 'recent' : 'ranked';
};

/** Brings every hidden post and video back; returns how many there were. */
const clearHidden = async (profileId) => {
    await ensureTable();
    const { count } = await prisma.feedFeedback.deleteMany({
        where: { profile: String(profileId), kind: { in: ['post', 'watch'] }, value: { lt: 0 } },
    });
    return count;
};

/** Prisma deletes for an account being removed (run after ensureTable()). */
const deletesForProfile = (profileId, postIds = [], watchIds = []) =>
    prisma.feedFeedback.deleteMany({
        where: {
            OR: [
                { profile: String(profileId) },
                { kind: 'author', target: String(profileId) },
                ...(postIds.length ? [{ kind: 'post', target: { in: postIds.map(String) } }] : []),
                ...(watchIds.length ? [{ kind: 'watch', target: { in: watchIds.map(String) } }] : []),
            ],
        },
    });

module.exports = {
    ensureTable,
    loadPrefs,
    shapePrefs,
    emptyPrefs,
    setPostFeedback,
    setWatchFeedback,
    snoozeAuthor,
    unsnoozeAuthor,
    setTopics,
    setOrder,
    clearHidden,
    deletesForProfile,
    SNOOZE_DAYS,
};
