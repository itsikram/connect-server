// The ways into an account besides its login token: password, fingerprint
// (device sign-in), face and Google. Changing one of them has to end the
// others, or whoever got in once keeps a way back.
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { prisma } = require("./db");
const { jwtVerifyKey } = require("./jwtKey");
const { matchesPassword, passwordMark, WITH_PASSWORD } = require("./sessionToken");
const { revokeAllDevices } = require("./deviceCredentials");
const { removeEncodings } = require("./faceEncodingStore");
const { closeStaleSockets } = require("../sockets/socketAuth");

// Kept in resetPasswordToken after a password was set through a link sent to
// the account's e-mail address: the address belongs to whoever has the
// password. The next reset link is stored behind the mark, so asking for one
// doesn't lose it. Reset tokens alone are 64 hex characters.
const EMAIL_PROVEN = "email-proven";
// Rows come without that column and without the password (config/prisma.js):
// read a user WITH_SIGN_INS when the mark matters.
const WITH_SIGN_INS = { omit: { password: false, resetPasswordToken: false } };
const isEmailProven = (user) => {
  if (user && !("resetPasswordToken" in user)) throw new Error("isEmailProven needs a user row read WITH_SIGN_INS");
  return String(user?.resetPasswordToken || "").startsWith(EMAIL_PROVEN);
};
const resetTokenFor = (user, hashedToken) => (isEmailProven(user) ? `${EMAIL_PROVEN}:${hashedToken}` : hashedToken);
const resetTokenIs = (hashedToken) => ({ in: [hashedToken, `${EMAIL_PROVEN}:${hashedToken}`] });

// A device that just changed the password uses its old token a moment longer
// (keepForAMoment); its socket is looked at again after that.
const SECOND_LOOK_MS = 25 * 1000;
const closeOldSockets = (io, profileId) => {
  if (!io || !profileId) return;
  const look = () => closeStaleSockets(io, profileId).catch((error) => console.error("[sign-ins] could not close sockets:", error.message));
  look();
  setTimeout(look, SECOND_LOOK_MS).unref();
};

/**
 * Stores a new password (null = none, for people who come in with Google) and
 * ends every other way in: device sign-ins, the face, open sockets and, through
 * the password mark, all tokens. The other phones and browsers also get no more
 * messages and calls, unless `keepPush`. All that goes first: if it fails, the
 * password is still the old one and the person simply tries again. Returns the
 * user row WITH_PASSWORD, ready for signSession.
 */
const replacePassword = async (user, password, { data = {}, io, keepPush = false } = {}) => {
  const userId = String(user.id || user._id);
  await revokeAllDevices(userId);
  if (user.profile) {
    await removeEncodings(prisma, user.profile);
    if (!keepPush) {
      await prisma.profile.updateMany({
        where: { id: String(user.profile) },
        data: { deviceTokens: [], webPushSubscriptions: [], browserIds: [] },
      });
    }
  }
  const updated = await prisma.user.update({
    where: { id: userId },
    data: {
      ...data,
      password: password === null ? null : await bcrypt.hash(password, 10),
      faceLoginEnabled: false,
      resetPasswordExpire: null, // an open reset link ends as well
    },
    ...WITH_PASSWORD,
  });
  closeOldSockets(io, user.profile);
  return updated;
};

// Taking an account over for good or deleting it needs more than a login token,
// which can be copied from an unlocked phone or browser: the password, or a
// sign-in just now.
const JUST_SIGNED_IN_MS = 15 * 60 * 1000;
/** null when the owner is there, else the answer to send (status 400: a 401 would sign the client out). */
const ownerMissing = async (req, user) => {
  const password = req.body?.currentPassword;
  if (typeof password === "string" && password && user.password) {
    if (await bcrypt.compare(password, user.password)) return null;
    return { code: "wrong_password", message: "Your current password is not right." };
  }
  // A fingerprint or face sign-in doesn't count: whoever holds a login token
  // can set one up and use it right away.
  const session = jwt.decode(req.headers.authorization);
  if (!session?.by && Date.now() - (Number(session?.st) || 0) < JUST_SIGNED_IN_MS) return null;
  return {
    code: "password_required",
    hasPassword: Boolean(user.password),
    message: `For your safety, please sign out, sign in again with ${user.password ? "your password" : "Google"} and then try once more.`,
  };
};

// Pictures of a face are easy to get, so a face alone never signs anybody in.
// It only works on a device where that account was signed in before: such a
// device holds this token, and it ends with the next password change.
const FACE_DEVICE = "face-device";
const signFaceDevice = (user) =>
  user?.faceLoginEnabled
    ? jwt.sign({ purpose: FACE_DEVICE, sub: String(user._id || user.id), pm: passwordMark(user) }, process.env.JWT_SECRET_KEY, { expiresIn: "365d" })
    : undefined;

/** Profile ids of the accounts whose face may be used on this device. */
const faceDeviceProfiles = async (tokens) => {
  const claims = (Array.isArray(tokens) ? tokens : []).slice(0, 20).map((token) => {
    try {
      const claim = jwt.verify(String(token), jwtVerifyKey());
      return claim.purpose === FACE_DEVICE && claim.pm ? claim : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
  if (!claims.length) return [];
  const users = await prisma.user.findMany({
    where: { id: { in: claims.map((claim) => claim.sub) }, faceLoginEnabled: true },
    ...WITH_PASSWORD,
  });
  return users
    .filter((user) => claims.some((claim) => claim.sub === String(user.id) && matchesPassword(claim, passwordMark(user))))
    .map((user) => String(user.profile));
};

module.exports = {
  EMAIL_PROVEN,
  WITH_SIGN_INS,
  isEmailProven,
  resetTokenFor,
  resetTokenIs,
  closeOldSockets,
  replacePassword,
  ownerMissing,
  signFaceDevice,
  faceDeviceProfiles,
};
