const Router = require("express").Router();
const {
  prefileHasStory,
  getProfileImages,
  profileGet,
  profilePost,
  updateBioPost,
  updateCoverPost,
  updateProfilePic,
  updateProfile,
  updateBanglaName,
  getNearbyProfiles,
  getOnlineStatus,
  getNearbyPlaces,
  followProfile,
  unfollowProfile,
  getFollowStatus,
  publicProfileGet,
} = require("../controllers/profileController");
const coverPicUpload = require("../middlewares/UploadCover");
const photosUpload = require("../middlewares/photosUpload");
const isAuth = require("../middlewares/isAuth");
const optionalAuth = require("../middlewares/optionalAuth");
const multer = require("multer");
const { rateLimit, byProfile } = require("../middlewares/rateLimit");
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } }); // Create an endpoint for image upload

const perProfile = (minutes, max, message) =>
  rateLimit({ windowMs: minutes * 60 * 1000, limits: [{ max, key: byProfile }], message });
// The page asks once when it opens and after a tap on "refresh".
const placesLimit = perProfile(10, 30, "Too many searches.");
// People change a picture a few times until they like it; each one is a post too.
const pictureLimit = perProfile(60, 40, "You are changing pictures very often.");
// Somebody going through the suggestions follows a few dozen people.
const followLimit = perProfile(60, 200, "You are following people very fast.");

Router.get("/", isAuth, cacheResponse({ ttl: 30, tags: CONTENT_TAGS }), profileGet);
Router.get("/public/:username", publicProfileGet); // no auth: SEO / logged-out profile view
Router.get("/hasStory", optionalAuth, prefileHasStory);
Router.get("/getImages", optionalAuth, getProfileImages); // post audience decides what the viewer sees
Router.get("/nearby", isAuth, getNearbyProfiles); // Get nearby profiles endpoint
Router.get("/nearby-places", isAuth, placesLimit, getNearbyPlaces); // Get nearby places from OpenStreetMap endpoint
Router.get("/online-status", isAuth, getOnlineStatus); // Check online status endpoint
Router.get("/online", isAuth, getOnlineStatus); // Backwards-compatible online status endpoint
Router.post("/", isAuth, profilePost);
Router.post(
  "/update/coverPic",
  isAuth,
  pictureLimit,
  upload.single("image"),
  updateCoverPost,
);
Router.post(
  "/update/profilePic",
  isAuth,
  pictureLimit,
  upload.single("image"),
  updateProfilePic,
);
Router.post("/update/bio", isAuth, updateBioPost);
Router.post("/update/bangla-name", isAuth, updateBanglaName);
Router.post("/update", isAuth, updateProfile);
Router.post("/follow", isAuth, followLimit, followProfile);
Router.post("/unfollow", isAuth, unfollowProfile);
Router.get("/follow-status", isAuth, getFollowStatus);

module.exports = Router;
