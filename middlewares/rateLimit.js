// Small in-memory rate limiter for the public sign-in and e-mail endpoints.
// The API runs as one process, so no shared store is needed.
//
// Mobile carriers put many people behind one address, so the per-address
// limits are generous and sign-in only counts *failed* attempts. The tight
// limit is the one per address + account.
const MAX_KEYS = 20000;

// Cloudflare sets CF-Connecting-IP itself and overwrites any value a client
// sends; req.ip would be a shared Cloudflare edge address on the live host.
const clientIp = (req) =>
  String(req.headers["cf-connecting-ip"] || req.ip || req.socket?.remoteAddress || "unknown")
    .trim()
    .slice(0, 64);

const accountOf = (req) => {
  const email = req.body?.email;
  return typeof email === "string" ? email.trim().toLowerCase().slice(0, 191) : "";
};

/**
 * @param {object} options
 * @param {number} options.windowMs
 * @param {Array<{ max: number, key: (req) => string }>} options.limits an empty key skips that limit
 * @param {number[]} [options.countStatuses] count only responses with these statuses (default: every request)
 * @param {() => number} [options.now]
 */
const rateLimit = ({ windowMs, limits, countStatuses, message = "Too many attempts.", now = Date.now }) => {
  const buckets = new Map(); // key -> { count, resetAt }

  const sweep = (time) => {
    for (const [key, bucket] of buckets) if (bucket.resetAt <= time) buckets.delete(key);
    // Still full of live entries: drop the oldest rather than grow without end.
    for (const key of buckets.keys()) {
      if (buckets.size < MAX_KEYS) break;
      buckets.delete(key);
    }
  };
  const read = (key, time) => {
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

  return (req, res, next) => {
    const time = now();
    const checks = limits
      .map(({ max, key }, index) => ({ max, key: key(req) && `${index}:${key(req)}` }))
      .filter((check) => check.key);

    for (const { max, key } of checks) {
      const bucket = read(key, time);
      if (bucket && bucket.count >= max) {
        const seconds = Math.max(1, Math.ceil((bucket.resetAt - time) / 1000));
        res.set("Retry-After", String(seconds));
        return res.status(429).json({
          success: false,
          message: `${message} Please try again in ${Math.ceil(seconds / 60)} minutes.`,
        });
      }
    }

    // Counted up front, so parallel requests cannot slip past the limit, and
    // given back when the response turns out not to count.
    for (const { key } of checks) add(key, 1);
    if (countStatuses) {
      res.once("finish", () => {
        if (!countStatuses.includes(res.statusCode)) for (const { key } of checks) add(key, -1);
      });
    }
    return next();
  };
};

const MINUTE = 60 * 1000;
const byIp = (req) => clientIp(req);
const byIpAndAccount = (req) => accountOf(req) && `${clientIp(req)}|${accountOf(req)}`;

/** Password checks: 401 = wrong password, 404 = no such account. */
const passwordLimit = () =>
  rateLimit({
    windowMs: 15 * MINUTE,
    countStatuses: [401, 404],
    limits: [
      { max: 10, key: byIpAndAccount },
      { max: 100, key: accountOf },
      { max: 100, key: byIp },
    ],
    message: "Too many failed sign-in attempts.",
  });

const signupLimit = () =>
  rateLimit({ windowMs: 60 * MINUTE, limits: [{ max: 40, key: byIp }], message: "Too many sign-ups from this network." });

/** Endpoints that send an e-mail on request. */
const emailLimit = () =>
  rateLimit({
    windowMs: 60 * MINUTE,
    limits: [
      { max: 5, key: accountOf },
      { max: 30, key: byIp },
    ],
    message: "Too many requests.",
  });

const resetLimit = () =>
  rateLimit({ windowMs: 15 * MINUTE, limits: [{ max: 30, key: byIp }], message: "Too many attempts." });

const passcheckLimit = () =>
  rateLimit({ windowMs: 15 * MINUTE, countStatuses: [401], limits: [{ max: 15, key: byIp }], message: "Too many attempts." });

module.exports = { rateLimit, clientIp, passwordLimit, signupLimit, emailLimit, resetLimit, passcheckLimit };
