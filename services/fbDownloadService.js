/**
 * Facebook video / Reel downloader.
 *
 * The app's Facebook screen is a logged-in WebView, so it usually hands us the
 * video's direct fbcdn MP4 link together with the post caption (which the user
 * may have edited). We try, in order:
 *   1. that direct fbcdn link (works for anything the user could watch),
 *   2. the link in the post's own page (public videos; needs no other program),
 *   3. yt-dlp on the post / reel URL,
 *   4. Cobalt on the post / reel URL.
 * The file then goes to media storage like a YouTube download and, when asked,
 * is posted to Watch with the caption.
 *
 * Progress lives in the same store as YouTube jobs, so
 * GET /api/yt-download/progress/:id and GET /api/fb-download/progress/:id both work.
 */
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");

const {
  DOWNLOAD_DIR,
  updateProgress,
  acquireDownloadSlot,
  releaseDownloadSlot,
  beginJob,
  endJob,
  failureText,
  uploadDownloadedMedia,
  createWatchFromVideo,
} = require("./ytDownloadService");
const { startYtDlp } = require("./ytDlpProcess");
const { tell, saveStream } = require("./downloadFile");
const { publicGet } = require("../utils/publicFetch");
const { readFacebookPage } = require("./facebookPage");
const { getStandaloneBinaryPath, isPart, wasTooLarge, PART_ONLY } = require("./ytDlpRunner");
const {
  getCobaltInstances,
  requestCobalt,
  downloadFileFromUrl,
} = require("./ytCobaltFallback");

const MAX_CAPTION = 5000;
const MAX_BYTES = Number(process.env.FB_DL_MAX_BYTES) || 1024 * 1024 * 1024; // 1 GB
const YTDLP_TIMEOUT_MS = Number(process.env.FB_DL_YTDLP_TIMEOUT_MS) || 10 * 60 * 1000;
const INFO_TIMEOUT_MS = 45000;
const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const FB_PAGE_HOSTS = /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i;
// Only fetch direct media from Facebook's CDN (never an arbitrary client URL).
const FB_MEDIA_HOSTS = /(^|\.)(fbcdn\.net)$/i;

const parseUrl = (value) => {
  try {
    return new URL(String(value || "").trim());
  } catch (_) {
    return null;
  }
};

const isFacebookPageUrl = (value) => {
  const u = parseUrl(value);
  return Boolean(u && /^https?:$/.test(u.protocol) && FB_PAGE_HOSTS.test(u.hostname));
};

const isFacebookMediaUrl = (value) => {
  const u = parseUrl(value);
  return Boolean(u && u.protocol === "https:" && FB_MEDIA_HOSTS.test(u.hostname));
};

/** Normalised https://www.facebook.com/... URL that yt-dlp and Cobalt understand. */
const normalizeFacebookUrl = (value) => {
  const u = parseUrl(value);
  if (!u) return null;
  if (/(^|\.)fb\.watch$/i.test(u.hostname)) return `https://fb.watch${u.pathname}`;
  if (!FB_PAGE_HOSTS.test(u.hostname)) return null;
  u.protocol = "https:";
  u.hostname = "www.facebook.com";
  // Tracking params only; keep v= / story_fbid= / id= that identify the post.
  ["mibextid", "rdid", "share_url", "__cft__[0]", "__tn__", "ref", "refsrc", "_rdr", "s", "fs", "sfnsn", "wtsid"].forEach(
    (key) => u.searchParams.delete(key),
  );
  u.hash = "";
  return u.toString();
};

/** Numeric video / reel id from a Facebook URL, when it has one. */
const extractFacebookVideoId = (value) => {
  const u = parseUrl(value);
  if (!u) return null;
  const fromQuery = u.searchParams.get("v") || u.searchParams.get("video_id");
  if (fromQuery && /^\d{5,}$/.test(fromQuery)) return fromQuery;
  const m = u.pathname.match(/\/(?:reels?|videos?|watch|share\/[rv])\/(?:[^/]+\/)*?(\d{5,})/i);
  return m ? m[1] : null;
};

// Cut first, and no pattern for the spaces: on a very long text that took hours.
const cleanCaption = (value) =>
  String(value || "")
    .slice(0, MAX_CAPTION * 2)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_CAPTION);

/** yt-dlp titles for reels look like "1.2K views · 30 reactions | caption | Page". */
const captionFromYtDlpInfo = (info) => {
  if (!info) return "";
  const description = cleanCaption(info.description);
  if (description) return description;
  // "1.2K views · 30 reactions | caption | Page name"
  const parts = String(info.title || "").slice(0, 1000).split(/\s+\|\s+/);
  if (parts.length > 1 && /\b(views?|reactions?|plays?)\b/i.test(parts[0])) parts.shift();
  if (parts.length > 1) parts.pop();
  const title = parts.join(" | ");
  if (/^(facebook|video|reel|facebook video)$/i.test(title.trim())) return "";
  return cleanCaption(title);
};

const ffmpegDir = () => {
  const candidates = [process.env.FFMPEG_PATH, "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", ffmpegInstaller.path].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return /ffmpeg(\.exe)?$/i.test(c) ? path.dirname(c) : c;
  }
  return path.dirname(ffmpegInstaller.path);
};

const MAX_OUTPUT = 20 * 1024 * 1024;

const runYtDlp = (args, { timeoutMs = YTDLP_TIMEOUT_MS, onLine } = {}) =>
  new Promise((resolve, reject) => {
    const bin = getStandaloneBinaryPath();
    if (!bin) {
      reject(new Error("yt-dlp is not available on this server"));
      return;
    }
    const child = startYtDlp(bin, args, { timeoutMs });
    let stdout = "";
    let stderr = "";
    const lines = (chunk) => {
      if (onLine) chunk.toString().split(/\r?\n|\r/).forEach((line) => line && onLine(line));
    };
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT);
      lines(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT);
      lines(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (child.timedOut) return reject(new Error("yt-dlp timed out"));
      if (code === 0) return resolve({ stdout, stderr });
      const errLine =
        stderr
          .split(/\r?\n/)
          .reverse()
          .find((l) => /ERROR:/.test(l)) || `yt-dlp exited with code ${code}`;
      return reject(new Error(errLine.replace(/^.*?ERROR:\s*/, "").trim()));
    });
  });

// yt-dlp's own desktop user agent: Facebook's mobile pages do not parse.
const commonYtDlpArgs = () => [
  "--no-playlist",
  "--no-warnings",
  "--force-ipv4",
  "--add-header",
  "Accept-Language:en-US,en;q=0.9",
];

/** Caption / title / thumbnail for a Facebook URL (public posts only). */
const fetchFacebookInfo = async (pageUrl) => {
  const url = normalizeFacebookUrl(pageUrl);
  if (!url) throw new Error("Not a Facebook link");
  try {
    const page = await readFacebookPage(url, extractFacebookVideoId(url));
    if (page.description || page.videoUrl) {
      return {
        id: page.id || null,
        caption: captionFromYtDlpInfo(page),
        title: cleanCaption(page.title).slice(0, 200),
        uploader: "",
        thumbnail: page.thumbnail,
        duration: null,
        videoUrl: page.videoUrl || null,
      };
    }
  } catch (err) {
    console.warn("[fb-download] page not read:", err.message);
  }
  const { stdout } = await runYtDlp([...commonYtDlpArgs(), "-J", "--", url], { timeoutMs: INFO_TIMEOUT_MS });
  const info = JSON.parse(stdout);
  const progressive = (info.formats || []).filter(
    (f) => f.url && f.vcodec !== "none" && f.acodec !== "none" && /^https:/.test(f.url),
  );
  const best = progressive.find((f) => f.format_id === "hd") || progressive.find((f) => f.format_id === "sd") || progressive[0];
  return {
    id: info.id ? String(info.id) : extractFacebookVideoId(url),
    caption: captionFromYtDlpInfo(info),
    title: cleanCaption(info.title).slice(0, 200),
    uploader: info.uploader || "",
    thumbnail: info.thumbnail || "",
    duration: info.duration || null,
    videoUrl: best?.url && isFacebookMediaUrl(best.url) ? best.url : null,
  };
};

/** 1. Direct fbcdn MP4 that the logged-in page exposed. */
const downloadDirect = async ({ mediaUrl, destPath, onProgress }) => {
  const res = await publicGet(mediaUrl, {
    responseType: "stream",
    timeout: 60000,
    headers: {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      Referer: "https://www.facebook.com/",
      Origin: "https://www.facebook.com",
    },
    validateStatus: () => true,
  });
  if (res.status >= 400) {
    res.data.destroy?.();
    throw new Error(`Facebook CDN returned HTTP ${res.status}`);
  }
  const type = String(res.headers["content-type"] || "").toLowerCase();
  if (type && !type.startsWith("video/") && !type.includes("octet-stream") && !type.startsWith("audio/")) {
    res.data.destroy?.();
    throw new Error(`Facebook CDN returned ${type}, not a video`);
  }
  if (type.startsWith("audio/")) {
    res.data.destroy?.();
    throw new Error("That link is an audio-only stream");
  }
  const total = Number(res.headers["content-length"]) || 0;
  if (total > MAX_BYTES) {
    res.data.destroy?.();
    throw new Error("Video is too large");
  }
  const size = await saveStream(res.data, destPath, {
    maxBytes: MAX_BYTES,
    onBytes: (loaded) => total && onProgress?.(10 + Math.round((loaded / total) * 80)),
  });
  if (size < 10 * 1024) throw new Error(`Downloaded file is too small (${size} bytes)`);
  return destPath;
};

/** 3. yt-dlp on the page URL; returns the file and the metadata it printed. */
const downloadWithYtDlpFacebook = async ({ pageUrl, outputPrefix, onProgress }) => {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const output = path.join(DOWNLOAD_DIR, `${outputPrefix}_ytdlp.%(ext)s`);
  let meta = null;
  const { stdout } = await runYtDlp(
    [
      ...commonYtDlpArgs(),
      "--no-simulate",
      "--newline",
      "--max-filesize",
      String(MAX_BYTES),
      "--break-match-filters", // a live broadcast has no end
      "!is_live",
      "--ffmpeg-location",
      ffmpegDir(),
      // Progressive hd/sd first (one file with sound), else DASH video + audio merged.
      "-f",
      "hd/sd/bv*[height<=1080][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=1080]+ba/b",
      "--merge-output-format",
      "mp4",
      "--print",
      "before_dl:FBMETA %(.{id,title,description,thumbnail,uploader})j",
      "--print",
      "after_move:FBFILE %(filepath)s",
      "-o",
      output,
      "--",
      normalizeFacebookUrl(pageUrl),
    ],
    {
      onLine: (line) => {
        const pct = line.match(/\[download\]\s+([\d.]+)%/);
        if (pct) onProgress?.(10 + Math.round(Number(pct[1]) * 0.8));
        if (line.startsWith("FBMETA ")) {
          try {
            meta = JSON.parse(line.slice(7));
          } catch (_) {}
        }
      },
    },
  );
  const fileLine = stdout.split(/\r?\n/).find((l) => l.startsWith("FBFILE "));
  let filePath = fileLine ? fileLine.slice(7).trim() : null;
  if (filePath && isPart(filePath)) filePath = null;
  if (!filePath || path.dirname(path.resolve(filePath)) !== path.resolve(DOWNLOAD_DIR) || !fs.existsSync(filePath)) {
    const found = fs.readdirSync(DOWNLOAD_DIR).find((f) => f.startsWith(`${outputPrefix}_ytdlp.`) && !/\.part$/.test(f) && !isPart(f));
    filePath = found ? path.join(DOWNLOAD_DIR, found) : null;
  }
  if (!filePath) throw wasTooLarge(DOWNLOAD_DIR, `${outputPrefix}_ytdlp.`) ? tell(PART_ONLY) : new Error("yt-dlp finished but no file was found");
  return { filePath, meta };
};

/** 4. Cobalt on the page URL. */
const downloadWithCobaltFacebook = async ({ pageUrl, destPath, onProgress }) => {
  let lastError = null;
  for (const instance of getCobaltInstances()) {
    try {
      const { mediaUrl } = await requestCobalt(instance, normalizeFacebookUrl(pageUrl), 1080, {});
      await downloadFileFromUrl(mediaUrl, destPath, onProgress, instance);
      return destPath;
    } catch (err) {
      lastError = err;
      console.warn(`[fb-download] Cobalt ${instance} failed:`, err.message);
    }
  }
  throw lastError || new Error("No Cobalt instance is configured");
};

const removeQuietly = (filePath) => {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
};

const runFacebookJob = async ({ progressId, baseUrl, pageUrl, videoUrl, caption, postAsWatch, profileId }) => {
  let filePath = null;
  await acquireDownloadSlot();
  const report = (patch) => updateProgress(progressId, { status: "running", ...patch });

  try {
    const userCaption = cleanCaption(caption);
    const label = (userCaption.split("\n")[0] || "Facebook video").slice(0, 120);
    report({ stage: "preparing", pct: 3, title: label, download_title: label, source: "facebook" });
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

    const failures = [];
    let meta = null;
    let source = null;
    const onProgress = (pct) => report({ stage: "downloading", pct: Math.min(90, Math.max(5, pct)) });

    const saveDirect = async (mediaUrl, name) => {
      const dest = path.join(DOWNLOAD_DIR, `${progressId}_fb.mp4`);
      try {
        report({ stage: "downloading", pct: 8 });
        filePath = await downloadDirect({ mediaUrl, destPath: dest, onProgress });
        source = name;
      } catch (err) {
        removeQuietly(dest);
        failures.push(`${name}: ${err.message}`);
        console.warn(`[fb-download] ${name} link failed:`, err.message);
      }
    };

    if (videoUrl && isFacebookMediaUrl(videoUrl)) await saveDirect(videoUrl, "facebook-direct");

    if (!filePath && pageUrl && isFacebookPageUrl(pageUrl)) {
      try {
        const url = normalizeFacebookUrl(pageUrl);
        const page = await readFacebookPage(url, extractFacebookVideoId(url));
        meta = page;
        if (isFacebookMediaUrl(page.videoUrl)) await saveDirect(page.videoUrl, "facebook-page");
        else failures.push("facebook-page: no video link in the page");
      } catch (err) {
        failures.push(`facebook-page: ${err.message}`);
        console.warn("[fb-download] page not read:", err.message);
      }
    }

    if (!filePath && pageUrl && isFacebookPageUrl(pageUrl)) {
      try {
        report({ stage: "downloading", pct: 8, source: "yt-dlp" });
        const result = await downloadWithYtDlpFacebook({ pageUrl, outputPrefix: progressId, onProgress });
        filePath = result.filePath;
        meta = result.meta || meta;
        source = "yt-dlp";
      } catch (err) {
        failures.push(`yt-dlp: ${err.message}`);
        console.warn("[fb-download] yt-dlp failed:", err.message);
      }
    }

    if (!filePath && pageUrl && isFacebookPageUrl(pageUrl) && process.env.YT_DL_DISABLE_COBALT !== "true") {
      const dest = path.join(DOWNLOAD_DIR, `${progressId}_cobalt.mp4`);
      try {
        report({ stage: "downloading", pct: 8, source: "cobalt" });
        filePath = await downloadWithCobaltFacebook({ pageUrl, destPath: dest, onProgress });
        source = "cobalt";
      } catch (err) {
        removeQuietly(dest);
        failures.push(`cobalt: ${err.message}`);
      }
    }

    if (!filePath) {
      console.warn("[fb-download] all sources failed:", failures.join(" | "));
      throw tell(
        "Could not download this Facebook video. Play it on Facebook first, then try again. " +
          "Private videos can only be saved while they are open in the app.",
      );
    }

    const finalCaption = userCaption || captionFromYtDlpInfo(meta) || "Facebook video";
    const finalTitle = (finalCaption.split("\n")[0] || "Facebook video").slice(0, 120);
    const shouldPostWatch = Boolean(profileId) && postAsWatch;

    report({ stage: "uploading", pct: 94, title: finalTitle, download_title: finalTitle });
    const upload = await uploadDownloadedMedia(filePath, shouldPostWatch ? "watch-videos" : "fb-downloads", false, baseUrl, profileId);
    if (!upload?.secure_url) throw new Error("Failed to upload the video to media storage");

    let watchPosted = false;
    let watchId = null;
    if (shouldPostWatch) {
      report({ stage: "uploading_watch", pct: 98 });
      try {
        const watch = await createWatchFromVideo(upload.secure_url, finalCaption, profileId, null, "Facebook video");
        watchPosted = true;
        watchId = String(watch.id || watch._id);
      } catch (err) {
        console.error("[fb-download] Watch post failed:", err);
        report({ stage: "watch_post_failed", pct: 99, watch_error: "Could not post to Watch" });
      }
    }

    updateProgress(progressId, {
      stage: "completed",
      status: "completed",
      pct: 100,
      file_url: upload.secure_url,
      title: finalTitle,
      download_title: finalTitle,
      watch_posted: watchPosted,
      watch_id: watchId,
      watch_caption: watchPosted ? finalCaption : undefined,
      source,
      storage: upload.provider || "gdrive",
      download_type: "video",
    });
  } catch (error) {
    console.error("[fb-download] job failed:", error.message);
    updateProgress(progressId, { stage: "failed", status: "failed", error: failureText(error) });
  } finally {
    releaseDownloadSlot();
    endJob(profileId, progressId);
  }
};

const startFacebookDownloadJob = (options) => {
  beginJob(options.profileId);
  const progressId = uuidv4().replace(/-/g, "");
  updateProgress(progressId, { stage: "starting", status: "running", pct: 0, source: "facebook" });
  setImmediate(() => runFacebookJob({ progressId, ...options }));
  return progressId;
};

module.exports = {
  startFacebookDownloadJob,
  fetchFacebookInfo,
  isFacebookPageUrl,
  isFacebookMediaUrl,
  normalizeFacebookUrl,
  extractFacebookVideoId,
  captionFromYtDlpInfo,
  cleanCaption,
};
