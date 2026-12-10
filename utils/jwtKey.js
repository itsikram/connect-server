// The JWT secret as a crypto KeyObject, for jwt.verify().
//
// Given a string secret, jsonwebtoken 9 first tries to parse it as a PEM
// public key, which throws, and only then makes an HMAC key from it. On every
// authenticated request that failed parse cost about 5% of the API process's
// CPU. Passing a ready KeyObject skips it; verification is unchanged (same
// key bytes, HS256/384/512 only).
const { createSecretKey } = require("crypto");

let cached = { secret: undefined, key: undefined };

/** KeyObject for `secret` (default JWT_SECRET_KEY); falsy secrets are returned as-is. */
function jwtVerifyKey(secret = process.env.JWT_SECRET_KEY) {
  if (!secret || typeof secret !== "string") return secret;
  if (cached.secret !== secret) {
    cached = { secret, key: createSecretKey(Buffer.from(secret)) };
  }
  return cached.key;
}

module.exports = { jwtVerifyKey };
