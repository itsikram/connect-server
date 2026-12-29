// The home PC publishes the changing addresses of its services (downloads,
// face check, Expo control) to this server and proves itself with a secret
// from the environment of both machines.
const { createHash, timingSafeEqual } = require("crypto");

const hash = (value) => createHash("sha256").update(String(value)).digest();

/** Compares two secrets in the same time whatever they share; never true without a secret. */
const sameSecret = (given, expected) => Boolean(expected) && timingSafeEqual(hash(given), hash(expected));

// The Cobalt key that stood in this public repository (.env.cobalt.example).
// Whoever read it there could send downloads and face checks to a server of
// their own, so it opens nothing any more.
const PUBLISHED_KEY = "19eeca57ff11a4ec90711f3556b2c39149ebf5dc182ae712cc8fe9884ea76ebe";

/** Express check of the secret in `header`; the first of the variables `names` that is set counts. */
const requireSyncSecret = (header, names) => (req, res, next) => {
  const expected = names.map((name) => String(process.env[name] || "").trim()).find(Boolean);
  if (!expected) {
    return res.status(503).json({ ok: false, error: `This sync is not configured: set ${names[0]} on the server and on the home PC` });
  }
  if (hash(expected).toString("hex") === PUBLISHED_KEY) {
    console.error(`[sync] ${req.path}: the key in use is public. Set a new one on the server and on the home PC.`);
    return res.status(503).json({ ok: false, error: `The key in use is public. Set a new ${names[0]} on the server and on the home PC` });
  }
  const fromBody = typeof req.body?.secret === "string" ? req.body.secret : "";
  const given = String(req.headers[header] || req.headers.authorization || fromBody)
    .replace(/^(Bearer|Api-Key)\s+/i, "")
    .trim();
  if (!sameSecret(given, expected)) {
    return res.status(401).json({ ok: false, error: "Invalid sync secret" });
  }
  return next();
};

module.exports = { requireSyncSecret, sameSecret };
