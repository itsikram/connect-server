const {
  startDownloadJob,
  getProgress,
  searchYouTubeVideos,
  extractYouTubeVideoId,
} = require("../services/ytDownloadService");
const { streamLinkFor, serveStream } = require("../services/ytStreamService");
const { prisma } = require("../utils/db");
const { requestOrigin } = require("../utils/requestOrigin");

const getPublicBaseUrl = (req) => {
  const fromEnv =
    process.env.PUBLIC_SERVER_URL || process.env.RENDER_EXTERNAL_URL;
  let base = fromEnv ? String(fromEnv).replace(/\/+$/, "") : "";

  if (!base) {
    const proto = String(
      req.get("x-forwarded-proto") || req.protocol || "https",
    )
      .split(",")[0]
      .trim();
    // The request's own origin, never a client-sent X-Forwarded-Host: this
    // base ends up in the stored media links of the finished download.
    base = requestOrigin(req) || `${proto}://${req.get("host") || ""}`;
  }

  if (process.env.RENDER === "true" || /\.onrender\.com$/i.test(base)) {
    base = base.replace(/^http:\/\//i, "https://");
  }

  return base;
};

exports.startDownload = async (req, res) => {
  try {
    const url = req.query.url;
    const height = req.query.height ? parseInt(req.query.height, 10) : null;
    const asyncJob = req.query.async_job !== "false";
    const audioOnly = req.query.audio_only === "true";
    // Post to Watch after download when requested (requires auth); audio-only downloads never post to Watch
    const postAsWatch = req.query.post_as_watch !== "false" && !audioOnly;
    const youtubeId = extractYouTubeVideoId(url);

    if (!url) {
      return res.status(400).json({ error: "url query parameter is required" });
    }

    const baseUrl = getPublicBaseUrl(req);
    const profileId = req.profile?._id;

    if (!profileId) {
      return res.status(401).json({
        error: "Authentication required",
        message: "Please log in to download videos",
      });
    }
    if (!youtubeId) {
      return res.status(400).json({ error: "This is not a link to a YouTube video." });
    }

    if (postAsWatch && youtubeId) {
      const existingWatch = await prisma.watch.findFirst({
        where: { author: String(profileId), youtubeId: String(youtubeId) },
      });
      if (existingWatch) {
        return res.json({
          status: "completed",
          already_downloaded: true,
          watch_id: String(existingWatch._id),
          youtube_id: youtubeId,
          file_url: existingWatch.videoUrl,
          title: existingWatch.caption,
        });
      }
    }

    if (!asyncJob) {
      return res.status(400).json({
        error: "Synchronous downloads are not supported. Use async_job=true",
      });
    }

    const progressId = startDownloadJob({
      baseUrl,
      url,
      height: Number.isFinite(height) ? height : null,
      postAsWatch,
      profileId,
      audioOnly,
      youtubeId,
    });

    return res.status(202).json({
      status: "accepted",
      progress_id: progressId,
      progress_url: `${baseUrl}/progress/${progressId}`,
      note: "Job started. Poll progress_url until status=completed to get file_url.",
    });
  } catch (error) {
    if (error.forPerson) return res.status(error.status || 400).json({ error: error.message });
    console.error("startDownload error:", error);
    return res.status(500).json({ error: "Failed to start download" });
  }
};

/**
 * The address that plays a YouTube video at once, as a stream, while its
 * download is still on the way (services/ytStreamService.js).
 */
exports.streamLink = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const profileId = req.profile?._id;
  if (!profileId) {
    return res.status(401).json({ error: "Authentication required" });
  }
  try {
    const link = await streamLinkFor({
      url: typeof req.query.url === "string" ? req.query.url : "",
      audio: req.query.audio === "true" || req.query.audio === "1",
      profileId: String(profileId),
      baseUrl: `${getPublicBaseUrl(req)}${req.baseUrl || ""}`,
    });
    return res.json(link);
  } catch (error) {
    const status = error.noStream ? error.status || 404 : 502;
    if (!error.noStream) console.error("streamLink error:", error.message || error);
    return res.status(status).json({
      error: status === 404 ? "This video cannot be streamed." : "Streaming is not available right now.",
      code: status === 404 ? "no_stream" : "stream_unavailable",
    });
  }
};

/** A file of a stream: the sound file, a list of an HLS stream, or a piece. */
exports.streamFile = (req, res) =>
  serveStream(req, res, {
    ticketText: String(req.params.ticket || ""),
    fileName: String(req.params.file || ""),
  });

exports.searchVideos = async (req, res) => {
  try {
    if (!req.profile?._id) return res.status(401).json({ error: "Please log in to search YouTube" });
    const query = String(req.query.q || req.query.query || "").trim();
    if (!query) {
      return res.status(400).json({ error: "q query parameter is required" });
    }

    const maxResults = req.query.maxResults;
    const result = await searchYouTubeVideos(query, maxResults, req.profile._id);
    return res.json(result);
  } catch (error) {
    const status = error.status || 500;
    const payload = { error: error.message || "YouTube search failed" };
    if (error.code) payload.code = error.code;
    if (status >= 500) {
      console.error("YouTube search error:", error.message || error);
    }
    return res.status(status).json(payload);
  }
};

exports.getProgress = async (req, res) => {
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
  });

  const data = await getProgress(req.params.progressId);
  if (!data) {
    return res.status(404).json({ error: "Progress id not found" });
  }
  return res.json(data);
};
