const {
  startFacebookDownloadJob,
  fetchFacebookInfo,
  isFacebookPageUrl,
  isFacebookMediaUrl,
  cleanCaption,
} = require("../services/fbDownloadService");
const { getProgress } = require("../services/ytDownloadService");
const { requestOrigin } = require("../utils/requestOrigin");

const publicBaseUrl = (req) => {
  const fromEnv = process.env.PUBLIC_SERVER_URL || process.env.RENDER_EXTERNAL_URL;
  if (fromEnv) return String(fromEnv).replace(/\/+$/, "");
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
  return requestOrigin(req) || `${proto}://${req.get("host") || ""}`;
};

/**
 * POST /api/fb-download/start
 * body: { url: post/reel page URL, videoUrl?: direct fbcdn MP4, caption?: string, postAsWatch?: boolean }
 */
exports.startFacebookDownload = async (req, res) => {
  try {
    const profileId = req.profile?._id || req.profile?.id;
    if (!profileId) return res.status(401).json({ error: "Please log in to download videos" });

    const body = req.body || {};
    const pageUrl = typeof body.url === "string" ? body.url.trim() : "";
    const videoUrl = typeof body.videoUrl === "string" ? body.videoUrl.trim() : "";
    const hasPage = isFacebookPageUrl(pageUrl);
    const hasMedia = isFacebookMediaUrl(videoUrl);

    if (!hasPage && !hasMedia) {
      return res.status(400).json({ error: "Open a Facebook video or reel first" });
    }

    const progressId = startFacebookDownloadJob({
      baseUrl: publicBaseUrl(req),
      pageUrl: hasPage ? pageUrl : "",
      videoUrl: hasMedia ? videoUrl : "",
      caption: cleanCaption(body.caption),
      postAsWatch: body.postAsWatch !== false,
      profileId: String(profileId),
    });

    return res.status(202).json({
      status: "accepted",
      progress_id: progressId,
      progress_url: `/api/fb-download/progress/${progressId}`,
    });
  } catch (error) {
    if (error.forPerson) return res.status(error.status || 400).json({ error: error.message });
    console.error("[fb-download] start failed:", error);
    return res.status(500).json({ error: "Could not start the download" });
  }
};

const MAX_READING = 2;
let reading = 0;

/** POST /api/fb-download/info  body: { url } -> caption / thumbnail for public posts. */
exports.getFacebookInfo = async (req, res) => {
  const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (!isFacebookPageUrl(url)) return res.status(400).json({ error: "Not a Facebook link" });
  // Each question starts a program of its own.
  if (reading >= MAX_READING) return res.status(429).json({ error: "Too many people are doing this right now. Please try again in a moment." });
  reading += 1;
  try {
    const info = await fetchFacebookInfo(url);
    return res.json(info);
  } catch (error) {
    console.warn("[fb-download] info failed:", error.message);
    return res.status(422).json({ error: "Could not read this Facebook video" });
  } finally {
    reading -= 1;
  }
};

exports.getFacebookProgress = async (req, res) => {
  res.set({ "Cache-Control": "no-store, no-cache, must-revalidate", Pragma: "no-cache", Expires: "0" });
  const data = await getProgress(req.params.progressId);
  if (!data) return res.status(404).json({ status: "unknown", error: "Unknown download job" });
  return res.json({ progress_id: req.params.progressId, ...data });
};
