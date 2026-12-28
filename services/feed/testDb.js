// An in-memory stand-in for the tables the feed reads, for tests only.
// It understands the parts of Prisma's query language the feed uses and
// throws on anything else, so a new kind of query cannot pass unnoticed.
const { prisma } = require('../../utils/db');
const cache = require('../../utils/cache');
const { forgetFacts } = require('./postFacts');
const { forgetWatchFacts } = require('./watchFacts');

const plain = (value) => (value instanceof Date ? value.getTime() : value ?? null);
const same = (a, b) => plain(a) === plain(b);

const OPERATORS = {
    in: (value, list) => list.some((item) => same(value, item)),
    notIn: (value, list) => !list.some((item) => same(value, item)),
    not: (value, other) => !same(value, other),
    // MySQL compares text without regard to case
    contains: (value, text) => String(value ?? '').toLowerCase().includes(String(text).toLowerCase()),
    equals: same,
    gte: (value, other) => plain(value) >= plain(other),
    gt: (value, other) => plain(value) > plain(other),
    lte: (value, other) => plain(value) <= plain(other),
    lt: (value, other) => plain(value) < plain(other),
};

// `relations`: field -> (row) => the row it points at, for filters like
// { connectDoc: { isOfficial: false } }.
const matches = (row, where, relations = {}) =>
    !where ||
    Object.entries(where).every(([key, wanted]) => {
        if (key === 'AND') return [].concat(wanted).every((part) => matches(row, part, relations));
        if (key === 'OR') return wanted.some((part) => matches(row, part, relations));
        if (relations[key]) {
            const target = relations[key](row);
            return Boolean(target) && matches(target, wanted);
        }
        if (wanted === null || typeof wanted !== 'object' || wanted instanceof Date) return same(row[key], wanted);
        return Object.entries(wanted).every(([name, arg]) => {
            if (!OPERATORS[name]) throw new Error(`testDb: "${name}" is not supported (${key})`);
            return OPERATORS[name](row[key], arg);
        });
    });

const withId = (row) => (row && typeof row === 'object' && 'id' in row ? { ...row, _id: row.id } : row);

let made = 0;
const newId = () => `f${String((made += 1)).padStart(23, '0')}`;

const table = (rows, { unique = [], decorate = (row) => row, model = '', relations } = {}) => {
    const touched = () => model && cache.invalidateModels([model]);
    const keyOf = (row) => unique.map((field) => row[field]).join('|');
    // A `select` that names a relation asks for the joined rows, as `include` does.
    const joins = (select) => Boolean(select) && Object.keys(select).some((key) => key.endsWith('Doc') || select[key] === Object(select[key]));
    const read = ({ where, orderBy, take, skip, include, select } = {}) => {
        let found = rows.filter((row) => matches(row, where, relations));
        if (orderBy) {
            const [[field, direction]] = Object.entries(orderBy);
            found = found.slice().sort((a, b) => (plain(a[field]) - plain(b[field])) * (direction === 'desc' ? -1 : 1));
        }
        if (skip) found = found.slice(skip);
        if (take) found = found.slice(0, take);
        return found.map((row) => withId(include || joins(select) ? decorate({ ...row }) : { ...row }));
    };
    return {
        rows,
        findMany: async (args) => read(args),
        findFirst: async (args) => read(args)[0] || null,
        findUnique: async (args) => read(args)[0] || null,
        count: async (args) => read(args).length,
        groupBy: async ({ by, where }) => {
            const [field] = by;
            const counts = new Map();
            rows.filter((row) => matches(row, where, relations)).forEach((row) => counts.set(row[field], (counts.get(row[field]) || 0) + 1));
            return [...counts].map(([value, count]) => ({ [field]: value, _count: { _all: count } }));
        },
        update: async ({ where, data }) => {
            const row = rows.find((item) => matches(item, where));
            if (!row) throw new Error('testDb: no row to update');
            Object.assign(row, data, { updatedAt: new Date() });
            touched();
            return { id: row.id };
        },
        createMany: async ({ data, skipDuplicates }) => {
            let count = 0;
            for (const item of [].concat(data)) {
                if (skipDuplicates && unique.length && rows.some((row) => keyOf(row) === keyOf(item))) continue;
                rows.push({ id: newId(), createdAt: new Date(), ...item });
                count += 1;
            }
            touched();
            return { count };
        },
        upsert: async ({ where, update, create }) => {
            const [wanted] = Object.values(where);
            let row = rows.find((item) => matches(item, wanted));
            if (row) Object.assign(row, update, { updatedAt: new Date() });
            else {
                row = { id: newId(), createdAt: new Date(), updatedAt: new Date(), ...create };
                rows.push(row);
            }
            touched();
            return { id: row.id };
        },
        deleteMany: async ({ where } = {}) => {
            const keep = rows.filter((row) => !matches(row, where));
            const count = rows.length - keep.length;
            rows.splice(0, rows.length, ...keep);
            touched();
            return { count };
        },
    };
};

/**
 * Puts `data` in place of the database and empties every cache.
 * data: { profiles, posts, reacts, comments, shares, views, reports,
 *         connects, requests, blocks, officialConnects, follows,
 *         relationships, messages, feedback, settings,
 *         watches, watchReacts, watchShares, watchViews }
 * A comment row belongs to a post (`post`) or to a video (`watch`).
 * Returns the tables, so a test can change rows and look at what was written.
 */
const useDb = (data = {}) => {
    const rowsOf = (name) => (data[name] || []).map((row) => ({ ...row }));
    const profiles = rowsOf('profiles');
    const reacts = rowsOf('reacts');
    const shares = rowsOf('shares');
    const posts = rowsOf('posts');
    const fullPost = (post) => ({
        ...post,
        authorDoc: withId(profiles.find((profile) => profile.id === post.author) || null),
        parentPostDoc: withId(posts.find((other) => other.id === post.parentPost) || null),
        reacts: reacts.filter((row) => row.post === post.id).map((row) => ({ id: row.id, profile: row.profile, type: row.type })),
        shares: shares.filter((row) => row.post === post.id).map((row) => ({ id: row.id, profile: row.profile })),
        mentions: [],
        viewers: [],
        comments: [],
    });
    const watchReacts = rowsOf('watchReacts');
    const watchShares = rowsOf('watchShares');
    const fullWatch = (watch) => ({
        ...watch,
        authorDoc: withId(profiles.find((profile) => profile.id === watch.author) || null),
        reacts: watchReacts.filter((row) => row.watch === watch.id).map((row) => ({ id: row.id, profile: row.profile, type: row.type })),
        shares: watchShares.filter((row) => row.watch === watch.id).map((row) => ({ id: row.id, profile: row.profile })),
        comments: [],
    });
    const profileOf = (field) => (row) => {
        const found = profiles.find((profile) => profile.id === row[field]);
        return found && { isOfficial: false, ...found };
    };
    const tables = {
        profile: table(profiles),
        post: table(posts, { decorate: fullPost }),
        postReact: table(reacts),
        comment: table(rowsOf('comments')),
        postShare: table(shares),
        postViewer: table(rowsOf('views'), { unique: ['post', 'profile'] }),
        watch: table(rowsOf('watches'), { decorate: fullWatch }),
        watchReact: table(watchReacts),
        watchShare: table(watchShares),
        watchView: table(rowsOf('watchViews'), { unique: ['watch', 'profile'] }),
        report: table(rowsOf('reports')),
        profileConnect: table(rowsOf('connects'), {
            unique: ['profile', 'connect'],
            relations: { profileDoc: profileOf('profile'), connectDoc: profileOf('connect') },
        }),
        connectRequest: table(rowsOf('requests')),
        officialConnect: table(rowsOf('officialConnects'), { unique: ['id'] }),
        block: table(rowsOf('blocks')),
        follow: table(rowsOf('follows')),
        relationship: table(rowsOf('relationships')),
        message: table(rowsOf('messages')),
        setting: table(rowsOf('settings')),
        feedFeedback: table(rowsOf('feedback'), { model: 'FeedFeedback' }),
    };
    for (const [model, value] of Object.entries(tables)) Object.defineProperty(prisma, model, { value, configurable: true });
    Object.defineProperty(prisma, '$executeRawUnsafe', { value: async () => 0, configurable: true });
    cache.clear();
    forgetFacts();
    forgetWatchFacts();
    return tables;
};

module.exports = { useDb, matches };
