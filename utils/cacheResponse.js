// Express middleware that caches successful JSON GET responses in memory
// (utils/cache.js). Entries are tagged with the Prisma models the response is
// built from, so any write to those tables drops them right away; the TTL only
// bounds how long an unchanged response is reused.
//
//   Router.get('/newsFeed', isAuth, cacheResponse({ ttl: 30, tags: CONTENT_TAGS }), getNewsFeed)
//
// Responses are cached per signed-in profile (anonymous requests share one
// entry per address). Clients see the exact same body, plus `X-Cache: HIT|MISS`.
const cache = require("./cache");

// Tag groups (Prisma model names).
const GRAPH_TAGS = ["Profile", "User", "ProfileConnect", "ConnectRequest", "Follow", "Block", "Relationship", "Setting"];
// PostViewer / StorySeen are left out on purpose: they are written on every
// view and would flush feeds constantly; a few seconds' stale view list is fine.
const CONTENT_TAGS = [
  ...GRAPH_TAGS,
  "Post",
  "PostReact",
  "PostShare",
  "PostMention",
  "Watch",
  "WatchReact",
  "WatchShare",
  "Story",
  "StoryReact",
  "Comment",
  "CmntReply",
];
const MESSAGE_TAGS = [...GRAPH_TAGS, "Message"];
const NOTIFICATION_TAGS = ["Notification"];

// The query fields that the handlers behind this middleware read. An address
// with any other one is answered, but not kept: with made-up fields everybody
// could fill the memory with copies of the same answer. A new field that a
// cached handler reads must be added here.
const KNOWN_FIELDS = new Set([
  "connectId", "fields", "friendId", "input", "limit", "lite", "page", "pageNumber",
  "profile", "profileId", "refresh", "requests", "single", "visit",
]);
// The longest is the search text, which is read up to 100 characters
const MAX_VALUE = 100;

/** The key for this request, or null when its answer is not to be kept. */
function keyFor(req) {
  const fields = Object.entries(req.query || {});
  if (fields.some(([name, value]) => !KNOWN_FIELDS.has(name) || typeof value !== "string" || value.length > MAX_VALUE)) return null;
  const viewer = req.profile?._id ? String(req.profile._id) : "anon";
  // Express reads "/API/Story/" as "/api/story", and the order of the fields
  // makes no difference: neither may give another copy.
  const path = `${req.baseUrl}${req.path}`.toLowerCase().replace(/\/+$/, "");
  return `res:${viewer}:${path}?${new URLSearchParams(fields.sort(([a], [b]) => (a < b ? -1 : 1)))}`;
}

// utils/cache.js limits how many entries there are, not how big they are, and
// one answer can be hundreds of kilobytes. So all answers kept here together
// have an end too, and a very big one is not kept at all.
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_ANSWERS = 5000;
const sizes = new Map(); // key -> bytes, oldest first
let total = 0;

const forget = (key) => {
  total -= sizes.get(key) || 0;
  sizes.delete(key);
};
const isFull = (part = 1) => total > MAX_TOTAL_BYTES * part || sizes.size > MAX_ANSWERS * part;

function keep(startedAt, key, text, ttlMs, tags) {
  const bytes = text.length * 2 + key.length * 2; // a text takes up to two bytes a letter
  if (bytes > MAX_ANSWER_BYTES) return;
  cache.setIfUnchanged(startedAt, key, text, ttlMs, tags);
  forget(key);
  if (cache.get(key) === undefined) return;
  sizes.set(key, bytes);
  total += bytes;
  if (!isFull()) return;
  // Those that are gone from the cache already (expired, or their table
  // changed) go first, then the oldest: a tenth at once, not one every time.
  for (const old of [...sizes.keys()]) if (cache.get(old) === undefined) forget(old);
  for (const old of [...sizes.keys()]) {
    if (!isFull(0.9)) break;
    cache.remove(old);
    forget(old);
  }
}

function cacheResponse({ ttl = 30, tags = CONTENT_TAGS } = {}) {
  const ttlMs = ttl * 1000;
  return (req, res, next) => {
    if (req.method !== "GET" || cache.disabled()) return next();
    const key = keyFor(req);
    if (!key) return next();

    const hit = cache.get(key);
    if (hit !== undefined) {
      res.set("X-Cache", "HIT");
      res.type("application/json");
      return res.status(200).send(hit);
    }

    const startedAt = cache.snapshot(tags);
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode === 200 && body !== undefined) {
        const text = JSON.stringify(body);
        keep(startedAt, key, text, ttlMs, tags);
        res.set("X-Cache", "MISS");
        res.type("application/json");
        return res.send(text);
      }
      return json(body);
    };
    return next();
  };
}

module.exports = { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS };
