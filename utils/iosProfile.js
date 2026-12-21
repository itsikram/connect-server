// The iPhone configuration profile (Settings → Profile Downloaded).
//
// Kept in memory and mounted before the body parsers, static folders and the
// database check, so it is still served while MySQL is down or starting.
const fs = require("fs");
const path = require("path");

const PROFILE_PATHS = ["/api/connect/ios-profile", "/connect.mobileconfig"];
const PROFILE_DIRS = [
  path.join(__dirname, "../public"),
  path.join(__dirname, "../build"),
  path.join(__dirname, "../../web/public"),
];

// Plain XML must be complete. A signed profile is DER (PKCS#7) and must start
// with 0x30; if a text tool mangled it (bytes >= 0x80 become EF BF BD), iOS
// says "Invalid Profile".
const isUsableProfile = (buf) => {
  if (buf.toString("latin1", 0, 5) === "<?xml") {
    return buf.toString("latin1").trimEnd().endsWith("</plist>");
  }
  return buf.length > 4 && buf[0] === 0x30 && buf.indexOf(Buffer.from([0xef, 0xbf, 0xbd])) === -1;
};

const readIosProfile = (dirs = PROFILE_DIRS) => {
  for (const dir of dirs) {
    for (const name of ["connect.mobileconfig", "connect.unsigned.mobileconfig"]) {
      try {
        const buf = fs.readFileSync(path.join(dir, name));
        if (isUsableProfile(buf)) return buf;
      } catch (_) {
        // not in this folder
      }
    }
  }
  return null;
};

let saved = null;
const sendIosProfile = (req, res) => {
  saved = saved || readIosProfile();
  if (!saved) return res.status(404).send("iOS profile not found");
  // Safari only offers Settings → Profile Downloaded with this MIME type.
  res.setHeader("Content-Type", "application/x-apple-aspen-config");
  res.setHeader("Content-Disposition", 'inline; filename="connect.mobileconfig"');
  // Without a length a download that was cut off can look finished.
  res.setHeader("Content-Length", saved.length);
  res.setHeader("Cache-Control", "no-store");
  return res.end(saved);
};

const mountIosProfile = (app) => app.get(PROFILE_PATHS, sendIosProfile);

module.exports = { mountIosProfile, readIosProfile, isUsableProfile };
