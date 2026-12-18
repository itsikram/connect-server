// Login tokens, and renewing them.
//
// A device can stay signed in to several accounts and switch between them.
// Only the account in front makes requests, so the others' 30-day tokens would
// run out while the user still expects them to be there. The apps therefore
// renew a stored account's token from time to time (POST /auth/session/renew).
//
// Two things keep a renewable token from living forever in the wrong hands:
//   pm  a mark derived from the password. After a password change the mark no
//       longer matches, so tokens from before it can't be renewed.
//   st  when the user last really signed in. Past MAX_SESSION_MS they have to
//       sign in again.
// Tokens issued before this existed carry neither and are simply not renewed;
// they keep working until they run out, as before.
const { createHmac, timingSafeEqual } = require("crypto");
const jwt = require("jsonwebtoken");

const DEFAULT_EXPIRES_IN = "30d";
const MAX_SESSION_MS = 180 * 24 * 60 * 60 * 1000;

const secret = () => process.env.JWT_SECRET_KEY;
const userIdOf = (user) => String(user?._id || user?.id || "");

/** Changes whenever the password does; says nothing about the password itself. */
const passwordMark = (user) =>
  createHmac("sha256", String(secret()))
    .update(`${userIdOf(user)}:${user?.password || ""}`)
    .digest("base64url")
    .slice(0, 22);

/** A login token for `user` (a whole User row: the password hash is needed). */
const signSession = (user, { expiresIn = DEFAULT_EXPIRES_IN, startedAt = Date.now() } = {}) =>
  jwt.sign({ user_id: userIdOf(user), st: startedAt, pm: passwordMark(user) }, secret(), { expiresIn });

const sameMark = (a, b) => {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && timingSafeEqual(left, right);
};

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
  return signSession(user, { startedAt: Number(decoded.st) });
};

module.exports = { signSession, renewSession, passwordMark, MAX_SESSION_MS };
