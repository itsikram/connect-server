// Social-graph helpers for profile payloads. The Mongo Profile document held
// connects / connectReqs / following / followers / blockedUsers arrays; they
// are now the ProfileConnect, ConnectRequest, Follow and Block tables. These
// helpers rebuild the old array shape (plus the followersCount /
// followingCount virtuals) so API responses stay the same.
const { prisma, populated, pluck, isValidId, toId } = require("./db");

const PRIVATE_OMIT = { deviceTokens: true, browserIds: true, webPushSubscriptions: true };

const USER_PUBLIC_SELECT = { id: true, firstName: true, surname: true };
const USER_OWN_SELECT = { id: true, firstName: true, surname: true, email: true, faceLoginEnabled: true };

const CONNECT_PUBLIC_SELECT = {
  id: true,
  fullName: true,
  displayName: true,
  username: true,
  nickname: true,
  profilePic: true,
  bio: true,
  isOfficial: true,
  isVerified: true,
  isActive: true,
  lastActive: true,
  user: true,
};
// No lastLocation here: a position is added per viewer by
// utils/locationPrivacy.js (attachVisibleLocations), never by a shared select.

// The official account is connected with everyone (utils/officialConnect.js).
// Its own connect list reads as empty: it would name every user.
const LISTED_CONNECTS = { profileDoc: { isOfficial: false } };

/** Include block that loads the five graph arrays as id rows. */
const GRAPH_INCLUDE = {
  connects: { where: LISTED_CONNECTS, select: { connect: true }, orderBy: { createdAt: "asc" } },
  connectReqs: { select: { requester: true }, orderBy: { createdAt: "asc" } },
  following: { select: { following: true }, orderBy: { createdAt: "asc" } },
  followers: { select: { follower: true }, orderBy: { createdAt: "asc" } },
  blockedUsers: { select: { blocked: true }, orderBy: { createdAt: "asc" } },
};

/**
 * Turn the join rows loaded with GRAPH_INCLUDE back into id arrays, add the
 * follower counters and move userDoc onto `user`. Rows from connects with a
 * `connectDoc` become populated profile objects.
 */
function shapeProfile(row) {
  if (!row || typeof row !== "object") return row;
  populated(row, "user");
  if (Array.isArray(row.connects)) {
    row.connects = row.connects
      .map((c) => (c.connectDoc !== undefined ? populated(c.connectDoc, "user") : c.connect))
      .filter((v) => v != null);
  }
  if (Array.isArray(row.connectReqs)) row.connectReqs = pluck(row.connectReqs, "requester");
  if (Array.isArray(row.following)) row.following = pluck(row.following, "following");
  if (Array.isArray(row.followers)) row.followers = pluck(row.followers, "follower");
  if (Array.isArray(row.blockedUsers)) row.blockedUsers = pluck(row.blockedUsers, "blocked");
  if (Array.isArray(row.followers) || Array.isArray(row.following)) {
    row.followersCount = Array.isArray(row.followers) ? row.followers.length : 0;
    row.followingCount = Array.isArray(row.following) ? row.following.length : 0;
  }
  return row;
}

// What somebody else may see of a profile. A list of what is allowed, never of
// what is left out: the row also holds who asked to connect, who is blocked and
// push addresses, and new columns must stay private. "Lives in", "From", work
// and schools are shown on the profile page of everybody.
const OTHERS_SEE = [
  "username", "nickname", "fullName", "displayName", "banglaName", "profilePic", "coverPic", "bio",
  "isOfficial", "isVerified", "isActive", "lastActive", "createdAt",
  "workPlaces", "schools", "presentAddress", "permanentAddress",
  "connects", "following", "followers", "followersCount", "followingCount",
];
// The last mood is shown in a chat with a friend.
const CONNECTS_SEE = ["lastEmotion", "lastEmotionText", "lastEmotionEmoji", "lastEmotionConfidence", "lastEmotionQuality"];
// Of the above, what is left for somebody this person has blocked.
const BLOCKED_SEE = [
  "username", "nickname", "fullName", "displayName", "banglaName", "profilePic", "coverPic", "bio",
  "isOfficial", "isVerified", "createdAt", "connects", "following", "followers",
];

/**
 * The profile as `viewerId` may see it: complete when it is their own, which the
 * loaded row decides and never the id or name in the request. Of the requests
 * and blocks others only see their own: the clients look there whether "I have
 * asked" or "I am blocked". Takes a row from shapeProfile(). A position is
 * added afterwards by utils/locationPrivacy.js.
 */
function forViewer(row, viewerId) {
  if (!row || typeof row !== "object") return row;
  const me = toId(viewerId);
  const owner = toId(row);
  if (me && owner === me) return row;

  const onlyMe = (list) => (Array.isArray(list) ? list.filter((item) => me && toId(item) === me) : []);
  const blockedMe = onlyMe(row.blockedUsers).length > 0;
  const allowed = blockedMe ? BLOCKED_SEE : [...OTHERS_SEE, ...(onlyMe(row.connects).length ? CONNECTS_SEE : [])];

  const seen = { id: owner, _id: owner };
  for (const key of allowed) if (row[key] !== undefined) seen[key] = row[key];
  if (row.user && typeof row.user === "object") {
    const { id, firstName, surname } = row.user;
    seen.user = { id, _id: id, firstName, surname };
  } else if (row.user !== undefined) {
    seen.user = row.user;
  }
  if (Array.isArray(row.connectReqs)) seen.connectReqs = onlyMe(row.connectReqs);
  if (Array.isArray(row.blockedUsers)) seen.blockedUsers = onlyMe(row.blockedUsers);
  if (blockedMe) {
    for (const key of ["connects", "following", "followers"]) if (seen[key]) seen[key] = onlyMe(seen[key]);
    seen.followersCount = seen.followers?.length || 0;
    seen.followingCount = seen.following?.length || 0;
    seen.isActive = false;
    seen.lastActive = null;
  }
  return seen;
}

/** Profile lookup by id or username, the way the old Profile.findOne(query) did. */
const profileWhere = (profileIdOrUsername) =>
  isValidId(profileIdOrUsername)
    ? { id: String(profileIdOrUsername) }
    : { username: String(profileIdOrUsername) };

/** Full profile (private push fields omitted) with graph arrays and user. */
async function findProfileWithGraph(where, { userSelect = USER_PUBLIC_SELECT, populateConnects = false } = {}) {
  const include = { ...GRAPH_INCLUDE, userDoc: { select: userSelect } };
  if (populateConnects) {
    include.connects = {
      where: LISTED_CONNECTS,
      select: {
        connect: true,
        connectDoc: { select: { ...CONNECT_PUBLIC_SELECT, userDoc: { select: USER_PUBLIC_SELECT } } },
      },
      orderBy: { createdAt: "asc" },
    };
  }
  const row = await prisma.profile.findFirst({ where, omit: PRIVATE_OMIT, include });
  return shapeProfile(row);
}

/** Id arrays of one graph edge for a profile. */
const graphIds = {
  connects: async (id) =>
    pluck(await prisma.profileConnect.findMany({ where: { profile: String(id), ...LISTED_CONNECTS }, select: { connect: true }, orderBy: { createdAt: "asc" } }), "connect"),
  connectReqs: async (id) =>
    pluck(await prisma.connectRequest.findMany({ where: { profile: String(id) }, select: { requester: true }, orderBy: { createdAt: "asc" } }), "requester"),
  following: async (id) =>
    pluck(await prisma.follow.findMany({ where: { follower: String(id) }, select: { following: true }, orderBy: { createdAt: "asc" } }), "following"),
  followers: async (id) =>
    pluck(await prisma.follow.findMany({ where: { following: String(id) }, select: { follower: true }, orderBy: { createdAt: "asc" } }), "follower"),
  blockedUsers: async (id) =>
    pluck(await prisma.block.findMany({ where: { profile: String(id) }, select: { blocked: true }, orderBy: { createdAt: "asc" } }), "blocked"),
};

module.exports = {
  PRIVATE_OMIT,
  USER_PUBLIC_SELECT,
  USER_OWN_SELECT,
  CONNECT_PUBLIC_SELECT,
  LISTED_CONNECTS,
  GRAPH_INCLUDE,
  shapeProfile,
  forViewer,
  profileWhere,
  findProfileWithGraph,
  graphIds,
};
