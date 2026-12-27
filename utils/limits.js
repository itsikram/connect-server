// Counting how often somebody does something, in memory: the API runs as one
// process, so no shared store is needed.
//
//   const mayInvite = createLimit({ windowMs: 60 * 1000, max: 10 });
//   if (!mayInvite(`${me}:${friend}`)) return refuse();
//
// middlewares/rateLimit.js is the same thing for HTTP routes.
const MAX_KEYS = 20000;

const createCounter = ({ windowMs, now = Date.now }) => {
  const buckets = new Map(); // key -> { count, resetAt }

  const sweep = (time) => {
    for (const [key, bucket] of buckets) if (bucket.resetAt <= time) buckets.delete(key);
    // Still full of live entries: drop the oldest tenth rather than grow without
    // end. A tenth at once, or every further new key would search them all again.
    if (buckets.size < MAX_KEYS) return;
    for (const key of buckets.keys()) {
      if (buckets.size <= MAX_KEYS * 0.9) break;
      buckets.delete(key);
    }
  };
  const read = (key, time = now()) => {
    const bucket = buckets.get(key);
    return bucket && bucket.resetAt > time ? bucket : null;
  };
  const add = (key, amount) => {
    const time = now();
    const bucket = read(key, time);
    if (bucket) {
      bucket.count += amount;
    } else if (amount > 0) {
      if (buckets.size >= MAX_KEYS) sweep(time);
      buckets.set(key, { count: amount, resetAt: time + windowMs });
    }
  };
  return { read, add };
};

/**
 * take(key, amount = 1) -> true and counted, or false when that would go over
 * `max` within `windowMs`. A refused attempt is not counted.
 */
const createLimit = ({ windowMs, max, now }) => {
  const counter = createCounter({ windowMs, now });
  return (key, amount = 1) => {
    if ((counter.read(key)?.count || 0) + amount > max) return false;
    counter.add(key, amount);
    return true;
  };
};

module.exports = { createCounter, createLimit };
