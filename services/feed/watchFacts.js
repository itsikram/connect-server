// What a video (a "watch") says, for ranking: its topics, hashtags, safety
// flags and the keys it shares with videos that are the same thing.
//
// Worked out once per version of a video and kept in memory, as
// services/feed/postFacts.js does for posts.
const { prisma, jsonArray } = require('../../utils/db');
const { topicsOfPost } = require('./topics');

const TEXT_SELECT = {
    id: true,
    createdAt: true,
    updatedAt: true,
    author: true,
    caption: true,
    feeling: true,
    youtubeId: true,
    aiCategories: true,
    aiContentSafetyFlags: true,
};

const KEEP = 4000;
const known = new Map();

const UNSAFE_FLAGS = new Set(['nsfw', 'spam', 'violence']);
const SAME_TEXT_MIN = 12;
const HASHTAG = /#([\p{L}\p{M}\p{N}_]{2,50})/gu;

/** Hashtags written in the caption: videos have no hashtag list of their own. */
const hashtagsOf = (row) => [...new Set([...String(row.caption || '').matchAll(HASHTAG)].map((match) => match[1].toLowerCase()))];

const stampOf = (row) => new Date(row.updatedAt || row.createdAt || 0).getTime();

// The same YouTube video, or the same words by the same author, uploaded
// again is one thing: ranker.diversify shows one of them near the top.
const sameKeys = (row) => {
    const keys = [`watch:${row.id}`];
    if (row.youtubeId) keys.push(`yt:${row.youtubeId}`);
    const text = String(row.caption || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
    if (text.length >= SAME_TEXT_MIN) keys.push(`${row.author || ''}:${text.slice(0, 80)}`);
    return keys;
};

/** The facts of one watch row read with TEXT_SELECT. */
const factsOf = (row) => {
    const hashtags = hashtagsOf(row);
    return {
        stamp: stampOf(row),
        author: row.author ? String(row.author) : '',
        topics: topicsOfPost({ ...row, hashtags, aiCategories: jsonArray(row.aiCategories) }),
        hashtags,
        same: sameKeys(row),
        flagged: jsonArray(row.aiContentSafetyFlags).some((flag) => UNSAFE_FLAGS.has(String(flag).toLowerCase())),
    };
};

const remember = (row) => {
    const facts = factsOf(row);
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
    const rows = await prisma.watch.findMany({ where: { id: { in: ids } }, select: TEXT_SELECT });
    rows.forEach(remember);
};

/**
 * Facts for `rows` ([{ id, updatedAt, createdAt }]) as a Map by id. A video
 * edited or categorised since it was last read is read again.
 */
const watchFactsFor = async (rows) => {
    const stale = rows.filter((row) => known.get(String(row.id))?.stamp !== stampOf(row)).map((row) => String(row.id));
    await readMissing(stale);
    const facts = new Map();
    for (const row of rows) {
        const hit = known.get(String(row.id));
        if (hit) facts.set(String(row.id), hit);
    }
    return facts;
};

/** Facts by id alone, for a person's history. */
const watchFactsByIds = async (ids) => {
    const wanted = [...new Set(ids.map(String))];
    await readMissing(wanted.filter((id) => !known.has(id)));
    const facts = new Map();
    for (const id of wanted) {
        const hit = known.get(id);
        if (hit) facts.set(id, hit);
    }
    return facts;
};

const forgetWatchFacts = () => known.clear();

module.exports = { watchFactsFor, watchFactsByIds, factsOf, sameKeys, hashtagsOf, forgetWatchFacts, TEXT_SELECT };
