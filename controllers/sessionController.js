const jwt = require("jsonwebtoken");
const { prisma } = require("../utils/db");
const { jwtVerifyKey } = require("../utils/jwtKey");
const { renewSession, WITH_PASSWORD } = require("../utils/sessionToken");
const { signFaceDevice } = require("../utils/signIns");

// What the account switcher shows for one signed-in account. Each account is
// asked about with its own token, so no account can read another's.
const accountOf = async (profile) => {
  const profileId = String(profile.id || profile._id);
  const user = profile.user && typeof profile.user === "object" ? profile.user : null;
  const unseen = { where: { receiverId: profileId, isSeen: false } };
  const [unreadMessages, unseenNotifications] = await Promise.all([
    prisma.message.count(unseen),
    prisma.notification.count(unseen),
  ]);
  return {
    userId: String(user?._id || user?.id || profile.user || ""),
    profileId,
    firstName: user?.firstName || "",
    surname: user?.surname || "",
    name: profile.fullName || [user?.firstName, user?.surname].filter(Boolean).join(" "),
    username: profile.username || "",
    profilePic: profile.profilePic || "",
    unreadMessages,
    unseenNotifications,
  };
};

exports.getSession = async (req, res, next) => {
  try {
    return res.status(200).json({ account: await accountOf(req.profile) });
  } catch (error) {
    return next(error);
  }
};

// A fresh token for an account that is still signed in. `accessToken` is null
// when the sign-in can't be extended (see utils/sessionToken.js); the current
// token then still works until it runs out.
exports.renewSession = async (req, res, next) => {
  try {
    const decoded = jwt.verify(req.headers.authorization, jwtVerifyKey());
    // Not from req.profile: that copy may be 30 s old, and this has to see a
    // password changed a moment ago.
    const user = await prisma.user.findUnique({ where: { id: String(decoded.user_id) }, ...WITH_PASSWORD });
    return res.status(200).json({
      account: await accountOf(req.profile),
      accessToken: user ? renewSession(decoded, user) : null,
      faceDevice: signFaceDevice(user),
    });
  } catch (error) {
    return next(error);
  }
};
