// What a post says, for ranking: its topics, hashtags, safety flags and the
// keys it shares with posts that say the same thing.
//
// Working these out means reading the caption, so it is done once per version
// of a post and kept in memory. A feed request then reads only ids and dates
// for the posts on offer, and the text of the few it has not met yet.
const { prisma, jsonArray } = require('../../utils/db');
const { topicsOfPost } = require('./topics');

const TEXT_SELECT = {
    id: true,
    createdAt: true,
    updatedAt: true,
    author: true,
    parentPost: true,
    caption: true,
    hashtags: true,
    feelings: true,
    location: true,
    aiCategories: true,
    aiContentSafetyFlags: true,
};

const KEEP = 6000;
const known = new Map();

const UNSAFE_FLAGS = new Set(['nsfw', 'spam', 'violence']);
const SAME_TEXT_MIN = 12;

const hashtagsOf = (post) => jsonArray(post.hashtags).map((tag) => String(tag).toLowerCase());

const stampOf = (row) => new Date(row.updatedAt || row.createdAt || 0).getTime();

// The same words by the same author (a daily prompt posted again), or a post
// and its re-shares, are one thing: ranker.diversify shows one near the top.
const sameKeys = (row) => {
    if (row.parentPost) return [`post:${row.parentPost}`];
    const keys = [`post:${row.id}`];
    const text = String(row.caption || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
    if (text.length >= SAME_TEXT_MIN) keys.push(`${row.author || ''}:${text.slice(0, 80)}`);
    return keys;
};

/** The facts of one post row read with TEXT_SELECT. */
const factsOf = (row) => ({
    stamp: stampOf(row),
    author: row.author ? String(row.author) : '',
    topics: topicsOfPost(row),
    hashtags: hashtagsOf(row),
    same: sameKeys(row),
    flagged: jsonArray(row.aiContentSafetyFlags).some((flag) => UNSAFE_FLAGS.has(String(flag).toLowerCase())),
});

const remember = (row) => {
    const facts = factsOf(row);
    // Oldest out first: a Map keeps the order things were put in.
    if (known.size >= KEEP) {
        let drop = Math.ceil(KEEP / 5);
        for (const id of known.keys()) {
            known.delete(id);
            drop -= 1;
            if (!drop) break;
        }
    }
    known.delete(String(row.id));
    known.set(String(row.id), facts);
    return facts;
};

const readMissing = async (ids) => {
    if (!ids.length) return;
    const rows = await prisma.post.findMany({ where: { id: { in: ids } }, select: TEXT_SELECT });
    rows.forEach(remember);
};

/**
 * Facts for `rows` ([{ id, updatedAt, createdAt }]) as a Map by id. A post
 * edited or categorised since it was last read is read again.
 */
const factsFor = async (rows) => {
    const stale = rows.filter((row) => known.get(String(row.id))?.stamp !== stampOf(row)).map((row) => String(row.id));
    await readMissing(stale);
    const facts = new Map();
    for (const row of rows) {
        const hit = known.get(String(row.id));
        if (hit) facts.set(String(row.id), hit);
    }
    return facts;
};

/** Facts by id alone, for a person's history: what is in memory is recent enough. */
const factsByIds = async (ids) => {
    const wanted = [...new Set(ids.map(String))];
    await readMissing(wanted.filter((id) => !known.has(id)));
    const facts = new Map();
    for (const id of wanted) {
        const hit = known.get(id);
        if (hit) facts.set(id, hit);
    }
    return facts;
};

const forgetFacts = () => known.clear();

module.exports = { factsFor, factsByIds, factsOf, sameKeys, hashtagsOf, forgetFacts, TEXT_SELECT };
