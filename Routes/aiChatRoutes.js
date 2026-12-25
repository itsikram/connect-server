const router = require("express").Router();
const multer = require("multer");
const isAuth = require("../middlewares/isAuth");
const { rateLimit } = require("../middlewares/rateLimit");
const {
  saveAIChat,
  getAIChatHistory,
  getLatestAIChat,
  deleteAIChat,
} = require("../controllers/aiChatController");
const {
  completeAiChat,
  streamAiChat,
  getAiProviders,
  warmupAiChat,
} = require("../controllers/aiCompleteController");
const { captionPhotos } = require("../controllers/photoCaptionController");
const { MAX_PHOTOS } = require("../utils/photoCaption");

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: MAX_PHOTOS, fields: 8, fieldSize: 32 * 1024 },
}).array("photos", MAX_PHOTOS);
const receivePhotos = (req, res, next) =>
  photoUpload(req, res, (error) => {
    if (error?.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ message: "This photo is too big. Try a smaller one." });
    }
    if (error) return res.status(400).json({ message: "The photos could not be received." });
    return next();
  });
// Every caption costs a share of the AI's limit that all users have together.
const captionLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limits: [{ max: 20, key: (req) => String(req.profile?._id || "") }],
  message: "That was a lot of captions.",
});

router.post("/save", isAuth, saveAIChat);
router.get("/history", isAuth, getAIChatHistory);
router.get("/latest", isAuth, getLatestAIChat);
router.delete("/delete", isAuth, deleteAIChat);
router.get("/providers", isAuth, getAiProviders);
router.post("/warmup", isAuth, warmupAiChat);
router.post("/complete", isAuth, completeAiChat);
router.post("/photo-caption", isAuth, captionLimit, receivePhotos, captionPhotos);
router.post("/complete-stream", isAuth, streamAiChat);

module.exports = router;
