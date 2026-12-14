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
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } }); // Create an endpoint for image upload

Router.get("/", isAuth, cacheResponse({ ttl: 30, tags: CONTENT_TAGS }), profileGet);
Router.get("/public/:username", publicProfileGet); // no auth: SEO / logged-out profile view
Router.get("/hasStory", optionalAuth, prefileHasStory);
Router.get("/getImages", optionalAuth, getProfileImages); // post audience decides what the viewer sees
Router.get("/nearby", isAuth, getNearbyProfiles); // Get nearby profiles endpoint
Router.get("/nearby-places", isAuth, getNearbyPlaces); // Get nearby places from OpenStreetMap endpoint
Router.get("/online-status", isAuth, getOnlineStatus); // Check online status endpoint
Router.get("/online", isAuth, getOnlineStatus); // Backwards-compatible online status endpoint
Router.post("/", isAuth, profilePost);
Router.post(
  "/update/coverPic",
  isAuth,
  upload.single("image"),
  updateCoverPost,
);
Router.post(
  "/update/profilePic",
  isAuth,
  upload.single("image"),
  updateProfilePic,
);
Router.post("/update/bio", isAuth, updateBioPost);
Router.post("/update/bangla-name", isAuth, updateBanglaName);
Router.post("/update", isAuth, updateProfile);
Router.post("/follow", isAuth, followProfile);
Router.post("/unfollow", isAuth, unfollowProfile);
Router.get("/follow-status", isAuth, getFollowStatus);

module.exports = Router;
