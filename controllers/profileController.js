const { prisma, isValidId, toId } = require("../utils/db");
const { visibleWhere, isStorableText, TOO_LONG } = require("../services/contentShape");
const presence = require("../sockets/presence");
const {
  PRIVATE_OMIT,
  USER_OWN_SELECT,
  GRAPH_INCLUDE,
  shapeProfile,
  forViewer,
  findProfileWithGraph,
  graphIds,
} = require("../utils/profileGraph");
const { listHasId } = require("../utils/ids");
const { personId, blockReason, blockedIds } = require("../utils/chatRules");
const { createLimit } = require("../utils/limits");
const { ownMediaUrl } = require("../utils/googleDrive");
const { saveNotification } = require("./notificationController");
const { sendPushToProfile } = require("../utils/pushNotifications");
const { deleteCloudinaryResources } = require("../utils/cloudinaryCleanup");
const { viewableLocationIds, attachVisibleLocations } = require("../utils/locationPrivacy");
const { calculateDistance, isValidLocation } = require("../services/ai/locationService");

const MONGO_ID_RE = /^[a-fA-F0-9]{24}$/;
const LITE_PROFILE_SELECT = {
  id: true,
  fullName: true,
  displayName: true,
  username: true,
  nickname: true,
  profilePic: true,
  coverPic: true,
  bio: true,
  isOfficial: true,
  isVerified: true,
  isActive: true,
  lastActive: true,
  appMenuOrder: true,
  user: true,
  ...GRAPH_INCLUDE,
};

// A profile payload carries a position (its own `lastLocation`, and the one of
// each connect listed in it) only where `viewerId` may see it: see
// utils/locationPrivacy.js. Profile reads leave the column out by default.
const withVisibleLocations = async (viewerId, profile) => {
  if (!profile) return profile;
  const listed = Array.isArray(profile.connects)
    ? profile.connects.filter((connect) => connect && typeof connect === "object")
    : [];
  await attachVisibleLocations(viewerId, [profile, ...listed]);
  return profile;
};

// Profile with `user` populated (own fields) and graph arrays, as returned by
// the old findByIdAndUpdate(..., { new: true }).populate("user").
const loadOwnProfile = async (profileId) =>
  withVisibleLocations(
    profileId,
    await findProfileWithGraph({ id: String(profileId) }, { userSelect: USER_OWN_SELECT }),
  );

// Plain profile with graph arrays, as returned by an unpopulated findByIdAndUpdate.
const loadPlainProfile = async (profileId) =>
  withVisibleLocations(
    profileId,
    shapeProfile(
      await prisma.profile.findUnique({
        where: { id: String(profileId) },
        omit: PRIVATE_OMIT,
        include: GRAPH_INCLUDE,
      }),
    ),
  );

const { Prisma } = require("@prisma/client");

const isMongoId = (value) => MONGO_ID_RE.test(String(value || ""));

// ── what people may change of their own profile ─────────────────────────
// Every column has to be named here with its type and size: the settings pages,
// the profile page, the app menu, the map and the AI agent of the website and
// the app send these. Anything else in the request is ignored. Pictures, the
// full name and columns the server keeps for itself are never taken from here.
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const refuse = (message) => Object.assign(new Error(message), { refused: true });

const text = (label, max) => (value) => {
  if (value === null) return undefined;
  if (typeof value !== "string") throw refuse(`${label} must be text`);
  if (value.length > max) throw refuse(`${label} must be ${max} characters or fewer`);
  return value;
};
// Of places to work and schools people enter a few; the pages show two texts each.
const entries = (label, detail) => (value) => {
  if (value === null) return Prisma.DbNull;
  if (!Array.isArray(value) || value.length > 50) throw refuse(`${label}: up to 50 can be saved`);
  return value.filter(isPlainObject).map((item) =>
    Object.fromEntries(["name", detail].map((key) => [key, text(label, 191)(item[key] ?? "")])));
};
const menuOrder = (value) => {
  // The menu has a few dozen entries.
  if (!Array.isArray(value) || value.length > 300 || value.some((item) => typeof item !== "string" || item.length > 100)) {
    throw refuse("Invalid app menu order");
  }
  return [...new Set(value)];
};
const position = (value) => {
  if (value === null) return Prisma.DbNull;
  const latitude = Number(value?.latitude);
  const longitude = Number(value?.longitude);
  if (!isPlainObject(value) || value.latitude == null || value.longitude == null || !isValidLocation(latitude, longitude)) {
    throw refuse("Invalid location");
  }
  const { timestamp } = value;
  const known = Number.isFinite(timestamp) || (typeof timestamp === "string" && timestamp.length <= 40);
  const stored = { latitude, longitude, timestamp: known ? timestamp : new Date().toISOString() };
  for (const key of ["accuracy", "altitude", "heading", "speed"]) {
    if (Number.isFinite(value[key])) stored[key] = value[key];
  }
  return stored;
};

// Profile.bio is VARCHAR(255): a longer value is a database error, not a save.
const BIO_MAX_LENGTH = 255;
const PROFILE_FIELDS = {
  username: text("Username", 64),
  nickname: text("Nickname", 64),
  displayName: text("Display name", 191),
  banglaName: text("Bengali name", 191),
  bio: text("Bio", BIO_MAX_LENGTH),
  presentAddress: text("Address", 500),
  permanentAddress: text("Address", 500),
  workPlaces: entries("Work", "designation"),
  schools: entries("Education", "degree"),
  appMenuOrder: menuOrder,
  lastLocation: position,
};

/** The columns to save. Throws an error with `refused` and a text for the person when a value does not fit. */
const profileData = (body) => {
  const data = {};
  for (const [key, read] of Object.entries(PROFILE_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key) || body[key] === undefined) continue;
    const value = read(body[key]);
    if (value !== undefined) data[key] = value;
  }
  return data;
};

// A picture is stored only when it is a file of this app: everybody who sees
// the profile opens the address. The clients send what the upload answered, or
// the picture they already have.
const NOT_UPLOADED = "The picture did not finish uploading. Please add it again.";
const ownPicture = async (value, current, req) =>
  typeof value === "string" && value === (current || "") ? value : ownMediaUrl(value, req);

// Live socket presence first, then a fresh DB flag (see sockets/presence.js).
const computeIsActive = (profile) =>
  Boolean(profile) && presence.statusFromProfile(profile).isActive;

const loadProfileDocument = async (profileId, { lite = false, viewerId = null } = {}) => {
  if (!profileId) return null;

  const where = isMongoId(profileId)
    ? { id: String(profileId) }
    : { username: String(profileId) };

  // forViewer() leaves the e-mail in when the row found is the viewer's own.
  const row = lite
    ? shapeProfile(
        await prisma.profile.findFirst({
          where,
          select: { ...LITE_PROFILE_SELECT, userDoc: { select: USER_OWN_SELECT } },
        }),
      )
    : await findProfileWithGraph(where, { userSelect: USER_OWN_SELECT, populateConnects: true });

  return withVisibleLocations(viewerId, forViewer(row, viewerId));
};

exports.prefileHasStory = async function (req, res, next) {
  try {
    const twentyFourHoursAgo = new Date();
    twentyFourHoursAgo.setHours(twentyFourHoursAgo.getHours() - 24);
    let profileId = req.query.profileId;
    
    if (!profileId) {
      return res.status(400).json({ message: "profileId is required", hasStory: "no" });
    }
    
    if (isValidId(profileId)) {
      // Only a story this person may open counts.
      const hasStory = await prisma.story.findFirst({
        where: {
          AND: [
            { author: profileId, createdAt: { gte: twentyFourHoursAgo } },
            await visibleWhere(req.profile),
          ],
        },
        select: { id: true },
      });
      if (hasStory == null) {
        return res.status(200).json({ message: "Story Not Available", hasStory: "no" });
      } else {
        return res.status(200).json({ message: "Story Available", hasStory: "yes" });
      }
    } else {
      return res.status(400).json({ message: "Invalid profileId format", hasStory: "no" });
    }
  } catch (error) {
    console.error("Error in prefileHasStory:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
exports.getProfileImages = async function (req, res, next) {
  let { profileId } = req.query;
  try {
    if (!isValidId(profileId)) {
      return res.status(400).json({ message: "Invalid profileId" });
    }
    let profileImages = await prisma.post.findMany({
      where: {
        AND: [
          { author: String(profileId) },
          // Mongo's { $ne: "null" } also matched documents without photos.
          { OR: [{ photos: null }, { photos: { not: "null" } }] },
          await visibleWhere(req.profile),
        ],
      },
      omit: { aiEmbedding: true, aiError: true },
      orderBy: { id: "asc" },
    });

    return res.status(200).json(profileImages);
  } catch (error) {
    return next(error);
  }
};

// Unauthenticated, search-engine-facing view of a profile (used by the web
// server to render /:username for Google and for logged-out visitors). Only
// display fields are returned, and only when the owner's posts are Public;
// any other postVisibility opts the profile out of search engines.
exports.publicProfileGet = async function (req, res) {
  try {
    const username = String(req.params.username || "").trim();
    if (!username || username.length > 64) {
      return res.status(404).json({ message: "Profile Not Found" });
    }

    const row = await prisma.profile.findFirst({
      where: { username },
      select: {
        id: true,
        username: true,
        fullName: true,
        displayName: true,
        nickname: true,
        bio: true,
        profilePic: true,
        coverPic: true,
        isVerified: true,
        isOfficial: true,
        createdAt: true,
        userDoc: { select: { firstName: true, surname: true } },
      },
    });
    if (!row) return res.status(404).json({ message: "Profile Not Found" });

    const setting = await prisma.setting.findFirst({
      where: { profile: row.id },
      select: { postVisibility: true },
    });
    const indexable = (setting?.postVisibility || "public") === "public";

    res.set("Cache-Control", "public, max-age=300");
    if (!indexable) {
      return res.status(200).json({ username: row.username, indexable: false });
    }

    const name =
      row.fullName ||
      row.displayName ||
      [row.userDoc?.firstName, row.userDoc?.surname].filter(Boolean).join(" ") ||
      row.username;

    return res.status(200).json({
      indexable: true,
      username: row.username,
      name,
      nickname: row.nickname || "",
      bio: row.bio || "",
      profilePic: row.profilePic || "",
      coverPic: row.coverPic || "",
      isVerified: Boolean(row.isVerified),
      isOfficial: Boolean(row.isOfficial),
      joinedAt: row.createdAt,
    });
  } catch (error) {
    console.error("Error in publicProfileGet:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

exports.profileGet = async function (req, res, next) {
  try {
    const profileId = req.query?.profileId || req.params?.profileId;
    const lite =
      req.query?.lite === "1" ||
      req.query?.lite === "true" ||
      req.query?.fields === "lite";

    if (!profileId) {
      return res.status(400).json({ message: "Profile ID is required" });
    }

    const found = await loadProfileDocument(profileId, { lite, viewerId: req.profile?._id });
    if (!found) {
      return res.status(404).json({ message: "Profile Not Found" });
    }

    return res.status(200).json(found);
  } catch (error) {
    console.error("Error in profileGet:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

exports.profilePost = async (req, res, next) => {
  try {
    const profileId = req.body.profile;
    if (!profileId) {
      return res.status(400).json({ message: "Profile ID is required" });
    }

    const lite = Boolean(req.body.lite);
    const found = await loadProfileDocument(profileId, { lite, viewerId: req.profile?._id });
    if (!found) {
      return res.status(404).json({ message: "Profile Not Found" });
    }

    return res.status(200).json(found);
  } catch (error) {
    next(error);
  }
};
exports.updateCoverPost = async (req, res, next) => {
  // Always the signed-in user's own profile; a profile id in the body is ignored.
  let profileId = req.profile._id;
  try {
    const previous = isValidId(profileId)
      ? await prisma.profile.findUnique({ where: { id: String(profileId) }, select: { id: true, coverPic: true } })
      : null;
    if (!previous) {
      return res.status(404).json({ message: "Profile not found" });
    }
    const coverPicUrl = await ownPicture(req.body.coverPicUrl, previous.coverPic, req);
    if (coverPicUrl === null) return res.status(400).json({ message: NOT_UPLOADED });
    await prisma.profile.update({ where: { id: previous.id }, data: { coverPic: coverPicUrl } });
    if (previous.coverPic && previous.coverPic !== coverPicUrl) {
      await deleteCloudinaryResources([previous.coverPic], { owner: previous.id });
    }
    // The web stores this answer as the signed-in profile, so send the updated
    // one in the same shape updateProfile returns.
    const updateProfile = await loadOwnProfile(previous.id);
    if (!updateProfile) {
      return res.status(404).json({ message: "Profile not found" });
    }
    return res.json(updateProfile);
  } catch (error) {
    return next(error);
  }
};

exports.updateProfilePic = async (req, res, next) => {
  let profileId = req.profile._id;
  let caption = req.body.caption;
  // The two kinds of post a new picture makes; the clients send "profilePic".
  let type = req.body.type === "profilePic" ? "profilePic" : "post";

  try {
    if (!isStorableText(caption)) return res.status(400).json({ message: TOO_LONG });
    const current = await prisma.profile.findUnique({ where: { id: String(profileId) }, select: { profilePic: true } });
    const profilePicUrl = req.body.profilePicUrl ? await ownPicture(req.body.profilePicUrl, current?.profilePic, req) : null;
    if (profilePicUrl === null) return res.status(400).json({ message: NOT_UPLOADED });

    let savedPost = await prisma.post.create({
      data: {
        type,
        caption,
        photos: profilePicUrl,
        author: String(profileId),
      },
    });

    await prisma.profile.update({
      where: { id: String(profileId) },
      data: { profilePic: profilePicUrl },
    });
    let updatedProfile = await loadPlainProfile(profileId);

    if (savedPost && updatedProfile) {
      return res.json(updatedProfile);
    }
    return res.status(404).json({ message: "Profile not found" });
  } catch (error) {
    return next(error);
  }
};

exports.updateBioPost = async (req, res, next) => {
  try {
    const { bio } = profileData({ bio: req.body?.bio });
    await prisma.profile.update({
      where: { id: String(req.profile._id) },
      data: { bio },
    });
    let updateProfile = await loadPlainProfile(req.profile._id);

    if (updateProfile) {
      return res.json(updateProfile);
    }
    return res.status(404).json({ message: "Profile not found" });
  } catch (error) {
    if (error.refused) return res.status(400).json({ message: error.message });
    return next(error);
  }
};
exports.updateProfile = async (req, res, next) => {
  try {
    const reqData = profileData(req.body || {});

    // Usernames identify accounts (public profile URLs, face login), so two
    // profiles must never share one.
    if (reqData.username !== undefined && reqData.username !== req.profile.username) {
      const username = reqData.username.trim();
      if (!username) {
        return res.status(400).json({ message: "Username must be 1-64 characters" });
      }
      // A name in the form of an id would be taken for the profile with that id.
      if (isMongoId(username) || isValidId(username)) {
        return res.status(400).json({ message: "Please choose another username" });
      }
      const taken = await prisma.profile.count({
        where: { username, NOT: { id: String(req.profile._id) } },
      });
      if (taken) {
        return res.status(409).json({ message: "That username is already taken" });
      }
      reqData.username = username;
    }

    // A surname is optional: people with one name must be able to save it.
    const firstName = typeof req.body.firstName === "string" ? req.body.firstName.trim() : "";
    if (firstName) {
      const userId = toId(req.profile.user);
      let surname = req.body.surname;
      if (typeof surname !== "string") {
        const current = await prisma.user.findUnique({ where: { id: userId }, select: { surname: true } });
        surname = current?.surname || "";
      }
      surname = surname.trim();
      reqData.fullName = [firstName, surname].filter(Boolean).join(" ");
      if (reqData.fullName.length > 191) {
        return res.status(400).json({ message: "Your name must be 191 characters or fewer" });
      }

      await prisma.user.updateMany({
        where: { id: userId },
        data: { firstName, surname },
      });
    }

    await prisma.profile.update({
      where: { id: String(req.profile._id) },
      data: reqData,
    });
    let updateProfile = await loadOwnProfile(req.profile._id);

    if (!updateProfile) {
      return res.status(404).json({ message: "Profile not found" });
    }
    return res.json(updateProfile);
  } catch (error) {
    if (error.refused) return res.status(400).json({ message: error.message });
    return next(error);
  }
};

// Update Bengali name
exports.updateBanglaName = async (req, res, next) => {
  try {
    const profileId = req.profile._id;
    const banglaName = profileData({ banglaName: req.body?.banglaName }).banglaName?.trim();

    if (!banglaName) {
      return res.status(400).json({ message: "Bengali name cannot be empty" });
    }

    const exists = await prisma.profile.updateMany({
      where: { id: String(profileId) },
      data: { banglaName },
    });
    const updatedProfile = exists.count ? await loadOwnProfile(profileId) : null;

    if (updatedProfile) {
      return res.status(200).json({
        success: true,
        message: "Bengali name updated successfully",
        profile: updatedProfile,
      });
    }

    return res.status(404).json({ message: "Profile not found" });
  } catch (error) {
    if (error.refused) return res.status(400).json({ message: error.message });
    console.error("Error updating Bengali name:", error);
    return res.status(500).json({ message: "Failed to update Bengali name" });
  }
};

// People near a point, for the map on the website ("Places near you").
//
// Only the signed-in person's own connects whose position they may see are
// looked at (utils/locationPrivacy.js: sharing on, no block between the two).
// Everyone else is left out completely, whatever point and radius are asked
// for: a list of "who is within X km of here" gives a position away as surely
// as coordinates do. The answer keeps the shape the website reads:
// { success, count, profiles: [{ ..., lastLocation: { latitude, longitude,
// timestamp }, distance, isConnect }] }.
exports.getNearbyProfiles = async (req, res, next) => {
  try {
    // `profileId` in the query is ignored: who is asking comes from the token.
    const { latitude, longitude, radius = 50 } = req.query;

    // Validate required parameters
    if (!latitude || !longitude) {
      return res.status(400).json({
        message: "Latitude and longitude are required",
      });
    }

    const userLat = parseFloat(latitude);
    const userLng = parseFloat(longitude);
    const maxRadius = parseFloat(radius); // in kilometers

    if (isNaN(maxRadius) || !isValidLocation(userLat, userLng)) {
      return res.status(400).json({
        message: "Invalid latitude, longitude, or radius values",
      });
    }

    const viewerId = req.profile?._id;
    if (!viewerId) {
      return res.status(401).json({ message: "Authentication required" });
    }

    const visible = await viewableLocationIds(viewerId, await graphIds.connects(viewerId));
    visible.delete(String(viewerId));
    const connects = visible.size
      ? await prisma.profile.findMany({
          where: { id: { in: [...visible] }, isOfficial: false },
          select: { id: true, fullName: true, displayName: true, profilePic: true, username: true, bio: true, lastLocation: true },
        })
      : [];

    const nearbyProfiles = [];
    for (const profile of connects) {
      const stored = profile.lastLocation;
      if (!stored || stored.latitude == null || stored.longitude == null) continue;
      const profileLat = Number(stored.latitude);
      const profileLng = Number(stored.longitude);
      // 0,0 is what a device sends when it has no fix yet.
      if (!isValidLocation(profileLat, profileLng) || (profileLat === 0 && profileLng === 0)) continue;

      const distance = calculateDistance(userLat, userLng, profileLat, profileLng);
      if (!(distance <= maxRadius)) continue;

      nearbyProfiles.push({
        _id: profile._id ?? profile.id,
        fullName: profile.fullName || profile.displayName || "User",
        displayName: profile.displayName,
        profilePic: profile.profilePic,
        username: profile.username,
        bio: profile.bio,
        lastLocation: {
          latitude: profileLat,
          longitude: profileLng,
          timestamp: stored.timestamp,
        },
        distance: parseFloat(distance.toFixed(2)),
        isConnect: true,
      });
    }

    // Sort by distance (nearest first)
    nearbyProfiles.sort((a, b) => a.distance - b.distance);

    return res.status(200).json({
      success: true,
      count: nearbyProfiles.length,
      profiles: nearbyProfiles,
    });
  } catch (error) {
    console.error("Error in getNearbyProfiles:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// The clients ask for the people they show, at most their whole list of connects.
const MAX_STATUS_IDS = 1000;

// HTTP-based online status checking
exports.getOnlineStatus = async (req, res, next) => {
  try {
    const { profileId, profileIds } = req.query;
    const rawIds = [];

    if (profileIds) {
      const parsed = Array.isArray(profileIds)
        ? profileIds
        : String(profileIds).split(",");
      rawIds.push(...parsed);
    }
    if (profileId) {
      rawIds.push(profileId);
    }

    const uniqueIds = [
      ...new Set(rawIds.map((id) => String(id || "").trim()).filter(isMongoId)),
    ].slice(0, MAX_STATUS_IDS);

    if (uniqueIds.length === 0) {
      return res.status(400).json({ isActive: false, lastSeen: null, statuses: {} });
    }

    // Across a block nobody sees whether the other is there.
    const apart = await blockedIds(toId(req.profile));
    const profiles = await prisma.profile.findMany({
      where: { id: { in: uniqueIds.filter((id) => !apart.has(id.toLowerCase())) } },
      select: { id: true, isActive: true, lastActive: true },
    });

    const statuses = {};
    profiles.forEach((profile) => {
      const lastSeen = profile.lastActive ? new Date(profile.lastActive) : null;
      statuses[String(profile._id)] = {
        isActive: computeIsActive(profile),
        lastSeen,
      };
    });

    uniqueIds.forEach((id) => {
      if (!statuses[id]) {
        statuses[id] = { isActive: false, lastSeen: null };
      }
    });

    if (uniqueIds.length === 1) {
      return res.status(200).json({
        ...statuses[uniqueIds[0]],
        statuses,
      });
    }

    return res.status(200).json({ statuses });
  } catch (error) {
    console.error("Error checking online status:", error);
    return res.status(500).json({ isActive: false, lastSeen: null, statuses: {} });
  }
};

// 300 places with their tags are far below this.
const MAX_PLACES_BYTES = 5 * 1024 * 1024;

/** The body as text; stops reading when a service sends more than it should. */
const readUpTo = async (response, maxBytes) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("The answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

exports.getNearbyPlaces = async (req, res, next) => {
  try {
    const { latitude, longitude } = req.query;

    // Validate required parameters
    if (!latitude || !longitude) {
      return res.status(400).json({
        message: "Latitude and longitude are required",
      });
    }

    // The clients ask for 2000 metres around the person. A larger area only
    // costs time here and at the free service that answers; and that service
    // gets the place to about 100 metres, not where exactly somebody is.
    const lat = Math.round(parseFloat(latitude) * 1000) / 1000;
    const lng = Math.round(parseFloat(longitude) * 1000) / 1000;
    const rad = Math.min(Math.max(parseInt(req.query.radius, 10) || 2000, 100), 5000);

    // Validate coordinates
    if (
      isNaN(lat) ||
      isNaN(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return res.status(400).json({
        message: "Invalid latitude or longitude values",
      });
    }

    const PLACE_TYPES = ["restaurant", "cafe", "park"];
    const mapPlaceTypeToOverpassTag = (type) => {
      switch (type) {
        case "restaurant":
          return '["amenity"="restaurant"]';
        case "cafe":
          return '["amenity"="cafe"]';
        case "park":
          return '["leisure"="park"]';
        default:
          return "";
      }
    };

    const aroundClauses = PLACE_TYPES.map((type) => {
      const tag = mapPlaceTypeToOverpassTag(type);
      return `
                node${tag}(around:${rad},${lat},${lng});
                way${tag}(around:${rad},${lat},${lng});
                relation${tag}(around:${rad},${lat},${lng});
            `;
    }).join("\n");

    const query = `
            [out:json][timeout:15];
            (
                ${aroundClauses}
            );
            out center tags 300;
        `;

    const overpassEndpoints = [
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
    ];

    const requestBody = new URLSearchParams({ data: query }).toString();

    let data = null;
    let lastError = null;

    for (const endpoint of overpassEndpoints) {
      try {
        const response = await fetch(
          endpoint,
          {
            method: "POST",
            headers: {
              "Content-Type":
                "application/x-www-form-urlencoded; charset=UTF-8",
              Accept: "application/json",
              "User-Agent": "connect-app/1.0 (nearby-places)",
            },
            body: requestBody,
            signal: AbortSignal.timeout(20000), // also while the answer comes in
          },
        );

        if (!response.ok) {
          const errorBody = await readUpTo(response, 20000).catch(() => "");
          lastError = new Error(
            `Overpass API request failed (${endpoint}) with status ${response.status}${errorBody ? `: ${errorBody.slice(0, 200)}` : ""}`,
          );
          continue;
        }

        data = JSON.parse(await readUpTo(response, MAX_PLACES_BYTES));
        break;
      } catch (requestError) {
        lastError = requestError;
      }
    }

    if (!data) {
      throw lastError || new Error("All Overpass API endpoints failed");
    }
    const seenPlaceIds = new Set();
    const places = [];

    (data.elements || []).forEach((place) => {
      const placeLat = place.lat ?? place.center?.lat;
      const placeLng = place.lon ?? place.center?.lon;
      if (typeof placeLat !== "number" || typeof placeLng !== "number") return;

      const placeKey = `${place.type}-${place.id}`;
      if (seenPlaceIds.has(placeKey)) return;
      seenPlaceIds.add(placeKey);

      const name = place.tags?.name || place.tags?.brand || "Place";
      const address = [
        place.tags?.["addr:housenumber"],
        place.tags?.["addr:street"],
      ]
        .filter(Boolean)
        .join(" ");
      const category =
        place.tags?.amenity || place.tags?.leisure || place.tags?.tourism || "";

      places.push({
        id: place.id,
        type: place.type,
        lat: placeLat,
        lng: placeLng,
        name,
        address,
        category,
      });
    });

    return res.status(200).json({
      success: true,
      places,
      count: places.length,
    });
  } catch (error) {
    console.error("Error fetching nearby places:", error);
    return res.status(500).json({ message: "Failed to fetch nearby places" });
  }
};

const parseTargetProfileId = (req) =>
  personId(
    req.body?.profileId ||
      req.body?.profile ||
      req.query?.profileId ||
      req.query?.profile,
  );

// Following, unfollowing and following again tells the person once a day.
const followNews = createLimit({ windowMs: 24 * 60 * 60 * 1000, max: 1 });

exports.followProfile = async (req, res, next) => {
  try {
    const myId = toId(req.profile);
    const targetId = parseTargetProfileId(req);
    if (!myId) return res.status(401).json({ message: "Unauthorized" });
    if (!targetId) return res.status(400).json({ message: "Invalid profile id" });
    if (targetId === myId) {
      return res.status(400).json({ message: "Cannot follow yourself" });
    }

    const target = await prisma.profile.findUnique({ where: { id: targetId }, select: { id: true, fullName: true } });
    if (!target) return res.status(404).json({ message: "Profile not found" });
    const blocked = await blockReason(myId, targetId);
    if (blocked) return res.status(403).json({ message: blocked });

    const me = await prisma.profile.findUnique({
      where: { id: myId },
      select: { id: true, fullName: true, profilePic: true },
    });

    if (!me) return res.status(401).json({ message: "Unauthorized" });

    // One Follow row replaces both following/followers $addToSet writes.
    const { count: added } = await prisma.follow.createMany({
      data: [{ follower: myId, following: targetId }],
      skipDuplicates: true,
    });
    me.following = await graphIds.following(myId);

    const io = req.app.get("io");
    if (added && io && typeof io.to === "function" && followNews(`${myId}:${targetId}`)) {
      try {
        await saveNotification(io, {
          receiverId: targetId,
          text: `${me.fullName || "Someone"} started following you`,
          link: `/${myId}`,
          icon: me.profilePic,
          type: "follow",
          data: { senderId: myId, senderName: me.fullName },
        });
      } catch (_e) {}
      try {
        await sendPushToProfile(targetId, {
          title: "New follower",
          body: `${me.fullName || "Someone"} started following you`,
          data: { type: "follow", senderId: myId },
        });
      } catch (_e) {}
    }

    return res.status(200).json({
      following: true,
      followingIds: me.following || [],
    });
  } catch (error) {
    next(error);
  }
};

exports.unfollowProfile = async (req, res, next) => {
  try {
    const myId = toId(req.profile);
    const targetId = parseTargetProfileId(req);
    if (!myId) return res.status(401).json({ message: "Unauthorized" });
    if (!targetId) return res.status(400).json({ message: "Invalid profile id" });

    await prisma.follow.deleteMany({ where: { follower: myId, following: targetId } });
    const meExists = await prisma.profile.findUnique({ where: { id: myId }, select: { id: true } });
    const me = meExists ? { following: await graphIds.following(myId) } : null;

    return res.status(200).json({
      following: false,
      followingIds: me?.following || [],
    });
  } catch (error) {
    next(error);
  }
};

exports.getFollowStatus = async (req, res, next) => {
  try {
    const myId = toId(req.profile);
    const targetId = parseTargetProfileId(req);
    if (!myId) return res.status(401).json({ message: "Unauthorized" });
    if (!targetId) return res.status(400).json({ message: "Invalid profile id" });

    const meExists = await prisma.profile.findUnique({ where: { id: myId }, select: { id: true } });
    const me = meExists ? { following: await graphIds.following(myId) } : null;

    return res.status(200).json({
      following: listHasId(me?.following, targetId),
      followingIds: me?.following || [],
    });
  } catch (error) {
    next(error);
  }
};
