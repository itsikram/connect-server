// Login tokens, and renewing them.
//
// A device can stay signed in to several accounts and switch between them.
// Only the account in front makes requests, so the others' 30-day tokens would
// run out while the user still expects them to be there. The apps therefore
// renew a stored account's token from time to time (POST /auth/session/renew).
//
// Two things keep a token from living forever in the wrong hands:
//   pm  a mark derived from the password. After a password change the mark no
//       longer matches: the token is refused everywhere and can't be renewed.
//   st  when the user last really signed in. Past MAX_SESSION_MS they have to
//       sign in again.
//   by  "device" or "face" when that sign-in used neither the password nor
//       Google. Both are set up with a login token alone, so they don't show
//       that the owner is there (ownerMissing in utils/signIns.js).
// Tokens issued before this existed (December 2026) carry neither and are
// simply not renewed; the last of them run out in January 2027.
const { createHmac, timingSafeEqual } = require("crypto");
const jwt = require("jsonwebtoken");

const DEFAULT_EXPIRES_IN = "30d";
const MAX_SESSION_MS = 180 * 24 * 60 * 60 * 1000;

const secret = () => process.env.JWT_SECRET_KEY;
const userIdOf = (user) => String(user?._id || user?.id || "");

// Rows are read without the password hash (config/prisma.js). Spread this into
// the query whose user gets a token: { where, ...WITH_PASSWORD }.
const WITH_PASSWORD = { omit: { password: false } };

/** Changes whenever the password does; says nothing about the password itself. */
const passwordMark = (user) =>
  createHmac("sha256", String(secret()))
    .update(`${userIdOf(user)}:${user?.password || ""}`)
    .digest("base64url")
    .slice(0, 22);

/** A login token for `user` (a User row read WITH_PASSWORD). */
const signSession = (user, { expiresIn = DEFAULT_EXPIRES_IN, startedAt = Date.now(), by } = {}) => {
  // Without the hash the mark would be wrong and the token refused at once.
  if (!user || !("password" in user)) throw new Error("signSession needs a user row read WITH_PASSWORD");
  return jwt.sign({ user_id: userIdOf(user), st: startedAt, pm: passwordMark(user), ...(by ? { by } : {}) }, secret(), { expiresIn });
};

const sameMark = (a, b) => {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && timingSafeEqual(left, right);
};

/** A login token for the admin panel, for an Admin row read WITH_PASSWORD. */
const signAdminSession = (admin) => {
  if (!admin || !("password" in admin)) throw new Error("signAdminSession needs an admin row read WITH_PASSWORD");
  return jwt.sign({ admin_id: userIdOf(admin), role: admin.role, pm: passwordMark(admin) }, secret(), { expiresIn: DEFAULT_EXPIRES_IN });
};

/** Was this token issued for the password that has this mark? */
const matchesPassword = (decoded, mark) => !decoded?.pm || sameMark(decoded.pm, mark);

// The device that changes the password still has a few requests on the way with
// its old token; refusing those would sign it out. Only that very token gets a
// moment, in which it is about to be replaced.
const REPLACED_TOKEN_MS = 20 * 1000;
const replacedTokens = new Map(); // token -> until
const tokenKey = (token) => createHmac("sha256", String(secret())).update(String(token)).digest("base64url");
const keepForAMoment = (token, now = Date.now()) => {
  for (const [key, until] of replacedTokens) if (until <= now) replacedTokens.delete(key);
  if (token) replacedTokens.set(tokenKey(token), now + REPLACED_TOKEN_MS);
};
const isBeingReplaced = (token, now = Date.now()) => (replacedTokens.size ? (replacedTokens.get(tokenKey(token)) || 0) > now : false);

/**
 * A fresh token for the same sign-in, or null when the user has to sign in
 * again. `decoded` is the verified payload of the current token, `user` the
 * current User row.
 */
const renewSession = (decoded, user, now = Date.now()) => {
  if (!decoded?.pm || !decoded.st || !userIdOf(user)) return null;
  if (String(decoded.user_id) !== userIdOf(user)) return null;
  if (!sameMark(decoded.pm, passwordMark(user))) return null;
  if (now - Number(decoded.st) > MAX_SESSION_MS) return null;
  return signSession(user, { startedAt: Number(decoded.st), by: decoded.by });
};

module.exports = { signSession, signAdminSession, renewSession, passwordMark, matchesPassword, keepForAMoment, isBeingReplaced, WITH_PASSWORD, MAX_SESSION_MS };
