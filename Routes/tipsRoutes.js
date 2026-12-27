const router = require("express").Router();
const isAuth = require("../middlewares/isAuth");
const { rateLimit, byProfile } = require("../middlewares/rateLimit");
const { sendTip } = require("../controllers/tipsController");

// Normal use is a few tips a day.
const tipLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 60, key: byProfile }], message: "You have sent many tips." });

router.post("/send", isAuth, tipLimit, sendTip);

module.exports = router;
