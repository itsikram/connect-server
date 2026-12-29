const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { v4: uuidv4 } = require("uuid");
const ytdl = require("@distube/ytdl-core");
const { storeMedia } = require("../utils/mediaStorage");
const { prisma, isValidId, pickModelFields } = require("../utils/db");
const { isMySQLReady } = require("../config/prisma");
const generateAndUploadThumbnail = require("../utils/generateThumbnail");
const {
  isYtDlpAvailable,
  downloadWithYtDlp,
  cleanupPartial,
  getBundledYtDlpPath,
  isBotBlockError,
  formatBotBlockError,
  normalizeYouTubeUrl,
  isFormatUnavailableError,
} = require("./ytDlpRunner");
const { downloadViaCobalt } = require("./ytCobaltFallback");
const { getCobaltUrl } = require("../utils/cobaltTunnelSync");
const { youtubeVideoId } = require("../utils/youtubeLink");
const { createCounter, createLimit } = require("../utils/limits");
const { tell, openOffered, saveStream } = require("./downloadFile");

const DOWNLOAD_DIR = path.join(require("os").tmpdir(), "connect-yt-downloads");
const JOB_PROGRESS = new Map();

/** Limit parallel YouTube jobs so home Cobalt / PC stays responsive. */
const YT_DL_MAX_CONCURRENT = Math.max(
  1,
  parseInt(process.env.YT_DL_MAX_CONCURRENT || "2", 10) || 2,
);
let ytDownloadActive = 0;
const ytDownloadWaiters = [];

const acquireDownloadSlot = () =>
  new Promise((resolve) => {
    if (ytDownloadActive < YT_DL_MAX_CONCURRENT) {
      ytDownloadActive += 1;
      resolve();
      return;
    }
    ytDownloadWaiters.push(resolve);
  });

const releaseDownloadSlot = () => {
  ytDownloadActive = Math.max(0, ytDownloadActive - 1);
  const next = ytDownloadWaiters.shift();
  if (next) {
    ytDownloadActive += 1;
    next();
  }
};

// Everybody shares the two places and the storage. The website and the app
// fetch one video after the other, so nobody has three jobs open by accident.
const MAX_OPEN_JOBS = 3;
const MAX_WAITING_JOBS = 50;
const HOUR_MS = 60 * 60 * 1000;
const MAX_BYTES_A_DAY = 5 * 1024 * 1024 * 1024;
const openJobs = new Map(); // profile id -> jobs that have not ended
const takeJob = createLimit({ windowMs: HOUR_MS, max: 60 });
const savedBytes = createCounter({ windowMs: 24 * HOUR_MS });

const refuse = (message) => Object.assign(tell(message), { status: 429 });

/** Counts a new job of this person, or throws what to tell them. */
const beginJob = (profileId) => {
  const me = String(profileId);
  if ((openJobs.get(me) || 0) >= MAX_OPEN_JOBS) throw refuse("Please wait until your other downloads have finished.");
  if (ytDownloadWaiters.length >= MAX_WAITING_JOBS) throw refuse("Too many people are downloading right now. Please try again later.");
  if ((savedBytes.read(me)?.count || 0) >= MAX_BYTES_A_DAY) throw refuse("You have downloaded a lot today. Please go on tomorrow.");
  if (!takeJob(me)) throw refuse("That is a lot of downloads. Please go on in an hour.");
  openJobs.set(me, (openJobs.get(me) || 0) + 1);
};

/** The job of `beginJob` is over, however it ended. */
const endJob = (profileId, progressId) => {
  const me = String(profileId);
  const left = (openJobs.get(me) || 0) - 1;
  if (left > 0) openJobs.set(me, left);
  else openJobs.delete(me);
  cleanupPartial(DOWNLOAD_DIR, progressId);
  // A phone may sleep for hours before it asks how it went
  setTimeout(() => JOB_PROGRESS.delete(progressId), 24 * HOUR_MS).unref();
};

/**
 * What the person sees when a download failed. Any text not written for them
 * stays in the log: it names our own machines and settings.
 */
const failureText = (error) => {
  if (error?.forPerson) return error.message;
  const text = String(error?.message || "");
  if (/sign in to confirm your age|age.restricted/i.test(text)) return "This video has an age limit, so it can't be saved.";
  if (/private video|members.only/i.test(text)) return "This video is private.";
  if (/video unavailable|not available in your country|has been removed|video\.unavailable/i.test(text)) return "This video is not available.";
  if (isBotBlockError(text)) return "YouTube doesn't let our server load this video right now. Please try again later.";
  return "Download failed. Please try again in a moment.";
};

if (!fs.existsSync(DOWNLOAD_DIR)) {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
}

const isRenderHost = () =>
  process.env.RENDER === "true" || process.env.YT_DL_RENDER_MODE === "true";

let cachedAgent = null;

const getYtdlAgent = () => {
  if (cachedAgent) return cachedAgent;

  const cookiesJson = process.env.YOUTUBE_COOKIES_JSON;
  const cookiesFile = process.env.YOUTUBE_COOKIES_FILE;

  try {
    if (cookiesJson) {
      const cookies = JSON.parse(cookiesJson);
      if (Array.isArray(cookies) && cookies.length) {
        cachedAgent = ytdl.createAgent(cookies);
        return cachedAgent;
      }
    }
    if (cookiesFile && fs.existsSync(cookiesFile)) {
      const cookies = JSON.parse(fs.readFileSync(cookiesFile, "utf8"));
      if (Array.isArray(cookies) && cookies.length) {
        cachedAgent = ytdl.createAgent(cookies);
        return cachedAgent;
      }
    }
  } catch (err) {
    console.warn("Failed to load YouTube cookies for ytdl-core:", err.message);
  }

  return null;
};

const sanitizeFileName = (name) => {
  if (!name) return "video";
  return (
    String(name)
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9. -]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .substring(0, 100) || "video"
  );
};

const pickFormat = (formats, targetHeight) => {
  const withAv = formats.filter((f) => f.hasVideo && f.hasAudio);
  const bestAudioFirst = (items) =>
    [...items].sort(
      (a, b) =>
        (b.height || 0) - (a.height || 0) ||
        (b.audioBitrate || b.audioQuality || 0) -
          (a.audioBitrate || a.audioQuality || 0) ||
        (b.bitrate || b.averageBitrate || 0) -
          (a.bitrate || a.averageBitrate || 0),
    );
  if (!withAv.length) {
    return ytdl.chooseFormat(formats, {
      quality: "highest",
      filter: "videoandaudio",
    });
  }
  if (!targetHeight) {
    return bestAudioFirst(withAv)[0];
  }
  const matching = withAv
    .filter((f) => f.height && f.height <= targetHeight)
    .sort(
      (a, b) =>
        (b.height || 0) - (a.height || 0) ||
        (b.audioBitrate || b.audioQuality || 0) -
          (a.audioBitrate || a.audioQuality || 0) ||
        (b.bitrate || b.averageBitrate || 0) -
          (a.bitrate || a.averageBitrate || 0),
    );
  return (
    matching[0] || bestAudioFirst(withAv)[0]
  );
};

// Behind the load balancer (PEER_SERVERS) a progress poll can reach another
// server than the one downloading, so progress goes through the database.
const sharesProgressInDb = () => isRenderHost() || Boolean(process.env.PEER_SERVERS);

const persistProgressToDb = (progressId, data) => {
  if (!sharesProgressInDb() || !isMySQLReady()) return;

  const id = String(progressId);
  const fields = pickModelFields("YtDownloadProgress", data);
  prisma.ytDownloadProgress.upsert({
    where: { id },
    update: fields,
    create: { ...fields, id },
  }).catch((err) => {
    console.warn("[yt-download] progress persist failed:", err.message);
  });
};

const updateProgress = (progressId, patch) => {
  const prev = JOB_PROGRESS.get(progressId) || {};
  const next = { ...prev, ...patch };
  JOB_PROGRESS.set(progressId, next);
  persistProgressToDb(progressId, next);
};

const getProgress = async (progressId) => {
  const cached = JOB_PROGRESS.get(progressId);
  if (cached) return cached;

  if (!sharesProgressInDb() || !isMySQLReady()) {
    return null;
  }

  try {
    const doc = await prisma.ytDownloadProgress.findUnique({ where: { id: String(progressId) } });
    if (!doc) return null;

    const { id: _rowId, _id, createdAt, updatedAt, ...stored } = doc;
    // Not kept in JOB_PROGRESS: another server may still be updating this job.
    return Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== null));
  } catch (err) {
    console.warn("[yt-download] progress load failed:", err.message);
    return null;
  }
};

const shouldUseYtdlCore = () => {
  if (isRenderHost()) return false;
  if (process.env.YT_DL_USE_YTDL_CORE === "true") return true;
  if (process.env.YT_DL_USE_YTDL_CORE === "false") return false;
  if (process.env.NODE_ENV === "production") return false;
  return true;
};

const downloadToFileYtdlCore = (info, format, filePath, agent, onProgress) =>
  saveStream(ytdl.downloadFromInfo(info, { format, agent: agent || undefined }), filePath, { onBytes: onProgress });

// Google Drive when Drive storage is on; Cloudinary only as the fallback
const uploadDownloadedMedia = (filePath, folder = "yt-downloads", audioOnly = false, baseUrl = null, owner = null) => {
  if (owner) savedBytes.add(String(owner), fs.statSync(filePath).size);
  return storeMedia({
    filePath,
    baseUrl,
    owner,
    folder,
    kind: audioOnly ? "audio" : "video",
    mimeType: audioOnly ? undefined : "video/mp4",
  });
};

const createWatchFromVideo = async (videoUrl, caption, profileId, youtubeId, fallbackCaption = "YouTube Video") => {
  // caption is a TEXT column; Facebook captions run longer than YouTube titles.
  const watchCaption =
    String(caption || fallbackCaption)
      .trim()
      .slice(0, 5000) || fallbackCaption;
  let thumbnail = "";
  try {
    const result = await generateAndUploadThumbnail(videoUrl, { owner: profileId });
    thumbnail = result?.secure_url || "";
  } catch (err) {
    console.warn("Watch thumbnail generation failed:", err.message);
    if (videoUrl && videoUrl.includes("/upload/")) {
      thumbnail = videoUrl
        .replace("/video/upload/", "/video/upload/so_1,w_720,h_405,c_fill/")
        .replace(/\.(mp4|mov|webm|mkv|avi)(\?.*)?$/i, ".jpg$2");
    }
  }

  return prisma.watch.create({
    data: {
      caption: watchCaption,
      videoUrl,
      author: profileId ? String(profileId) : null,
      thumbnail,
      feeling: "",
      audience: 3,
      youtubeId: youtubeId || null,
    },
  });
};

/** Reliable YouTube title for Watch caption (works even when yt-dlp filename is a UUID). */
const fetchYouTubeTitle = async (url) => {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
    const res = await axios.get(oembedUrl, {
      timeout: 15000,
      headers: { "User-Agent": "Connect-Server/1.0" },
    });
    const title = res.data?.title;
    if (title && String(title).trim()) return String(title).trim();
  } catch (err) {
    console.warn("[yt-download] oEmbed title failed:", err.message);
  }
  return null;
};

const downloadWithYtDlpBackend = async ({
  progressId,
  url,
  height,
  audioOnly,
}) => {
  let lastPct = 5;
  const report = (patch) => {
    if (patch.pct !== undefined && patch.pct >= lastPct) {
      lastPct = patch.pct;
    }
    updateProgress(progressId, {
      status: "running",
      ...patch,
      pct: patch.pct !== undefined ? patch.pct : lastPct,
    });
  };

  if (!(await isYtDlpAvailable())) {
    const bundled = getBundledYtDlpPath();
    throw new Error(
      bundled
        ? "yt-dlp binary missing or not executable on this server"
        : "yt-dlp is not installed. Add youtube-dl-exec to package.json and redeploy.",
    );
  }

  console.log("[yt-download] Downloading with yt-dlp on Node.js server");
  report({ stage: "downloading", pct: 5, source: "yt-dlp" });

  const { filePath, title } = await downloadWithYtDlp({
    url,
    outputDir: DOWNLOAD_DIR,
    outputPrefix: progressId,
    height,
    audioOnly,
    onProgress: (pct) =>
      report({
        stage: "downloading",
        pct,
        title: audioOnly ? "audio" : "video",
        download_title: audioOnly ? "audio" : "video",
      }),
  });

  return {
    title: title || (audioOnly ? "audio" : "video"),
    source: "yt-dlp",
    filePath,
  };
};

const downloadViaCobaltBackend = async ({
  progressId,
  url,
  height,
  audioOnly,
}) => {
  let lastPct = 5;
  const report = (pct, stage = "downloading") => {
    if (pct >= lastPct) lastPct = pct;
    updateProgress(progressId, {
      status: "running",
      stage,
      pct: lastPct,
      source: "cobalt",
      title: "video",
      download_title: "video",
    });
  };

  console.log("[yt-download] Downloading via Cobalt API");
  report(5, "starting");

  let heartbeat = setInterval(() => {
    if (lastPct < 14) report(lastPct + 1, "preparing");
  }, 1500);

  try {
    return await downloadViaCobalt({
      url,
      height,
      audioOnly,
      outputDir: DOWNLOAD_DIR,
      outputPrefix: progressId,
      onProgress: (pct) => report(pct, pct < 20 ? "preparing" : "downloading"),
    });
  } finally {
    clearInterval(heartbeat);
  }
};

const DEFAULT_LIVE_YT_SERVER_URL = "https://mystorefrontsigns.com/ytv-dl";
const getLiveYtServerUrl = () =>
  String(process.env.YT_DL_LIVE_SERVER_URL || DEFAULT_LIVE_YT_SERVER_URL).replace(/\/+$/, "");

// Admin setting (feature flag ytDownloadUseLiveServer): which server downloads from YouTube.
const shouldUseLiveYtServer = async () => {
  try {
    const { loadFeatureFlags } = require("../controllers/monetizationSettingsController");
    const flags = await loadFeatureFlags();
    return flags.ytDownloadUseLiveServer === true;
  } catch (err) {
    console.warn("[yt-download] Could not read downloader server setting:", err.message);
    return false;
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Download through the live ytv-dl server (FastAPI + yt-dlp on GoDaddy hosting):
 * start a job there, poll its progress, then copy the finished file here so the
 * normal Cloudinary upload / Watch posting continues unchanged.
 */
const downloadViaLiveYtServer = async ({ progressId, url, height, audioOnly }) => {
  const base = getLiveYtServerUrl();
  const report = (pct, stage = "downloading", extra = {}) =>
    updateProgress(progressId, { status: "running", stage, pct, source: "live-server", ...extra });

  console.log(`[yt-download] Downloading via live server ${base}`);
  report(5, "starting");

  const params = {
    url,
    ext: audioOnly ? "mp3" : "mp4",
    link_only: true,
    async_job: true,
    fast: true,
  };
  if (height && !audioOnly) params.height = height;

  const start = await axios.get(`${base}/download`, { params, timeout: 60000 });
  const remoteId = start.data?.progress_id;
  if (!remoteId) throw new Error("Live YouTube server did not return a job id");

  const deadline = Date.now() + 30 * 60 * 1000;
  let remote = null;
  let failures = 0;
  while (Date.now() < deadline) {
    await sleep(2000);
    try {
      const res = await axios.get(`${base}/progress/${encodeURIComponent(remoteId)}`, {
        timeout: 20000,
        validateStatus: (s) => s < 500,
      });
      failures = 0;
      remote = res.data || {};
    } catch (err) {
      if (++failures >= 5) throw new Error(`Live YouTube server not responding: ${err.message}`);
      continue;
    }
    if (remote.status === "completed" && remote.file_url) break;
    if (remote.status === "error" || remote.status === "failed" || remote.error) {
      throw new Error(remote.error || remote.detail || "Live YouTube server download failed");
    }
    const remotePct = Number(remote.pct) || 0;
    report(Math.min(80, 5 + Math.round(remotePct * 0.75)), remote.stage === "postprocessing" ? "processing" : "downloading");
  }
  if (!remote || remote.status !== "completed" || !remote.file_url) {
    throw new Error("Live YouTube server timed out");
  }

  report(82, "transferring");
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const ext = path.extname(new URL(remote.file_url).pathname).match(/^\.\w{1,5}$/)?.[0] || (audioOnly ? ".mp3" : ".mp4");
  const filePath = path.join(DOWNLOAD_DIR, `${progressId}_live${ext}`);
  const fileRes = await openOffered(remote.file_url, base);
  if (fileRes.status >= 400) {
    fileRes.data.destroy();
    throw new Error(`Live YouTube server answered HTTP ${fileRes.status} for the finished file`);
  }
  await saveStream(fileRes.data, filePath);

  const title = String(remote.filename || "")
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/-[0-9a-f]{8}$/i, "")
    .replace(/_/g, " ")
    .trim();
  return { title: title || (audioOnly ? "audio" : "video"), source: "live-server", filePath };
};

const downloadVideo = async ({ progressId, url, height, audioOnly }) => {
  if (await shouldUseLiveYtServer()) {
    return downloadViaLiveYtServer({ progressId, url, height, audioOnly });
  }

  let lastError = null;
  const cobaltEnabled = process.env.YT_DL_DISABLE_COBALT !== "true";
  const cobaltUrl = getCobaltUrl();
  const hasCobaltUrl = Boolean(cobaltUrl);
  const onRender = isRenderHost();
  const cobaltOnly = process.env.YT_DL_COBALT_ONLY === "true" || onRender;

  if (onRender && !hasCobaltUrl) {
    throw new Error(
      "COBALT_API_URL is not set on Render. YouTube blocks Render IPs — " +
        "set COBALT_API_URL to your home Cobalt tunnel URL and redeploy.",
    );
  }

  // Prefer Cobalt on Render, or when YT_DL_PREFER_COBALT / YT_DL_COBALT_ONLY (local test)
  const preferCobalt =
    cobaltEnabled &&
    hasCobaltUrl &&
    (onRender || process.env.YT_DL_PREFER_COBALT === "true" || cobaltOnly);

  const tryYtDlp = async () => {
    if (cobaltOnly) {
      console.log("[yt-download] Skipping yt-dlp (Cobalt-only mode on Render)");
      return null;
    }
    try {
      return await downloadWithYtDlpBackend({
        progressId,
        url,
        height,
        audioOnly,
      });
    } catch (err) {
      if (err.forPerson) throw err;
      lastError = err;
      console.warn("[yt-download] yt-dlp failed:", err.message);
      return null;
    }
  };

  const tryCobalt = async () => {
    if (!cobaltEnabled) return null;
    try {
      return await downloadViaCobaltBackend({
        progressId,
        url,
        height,
        audioOnly,
      });
    } catch (cobaltErr) {
      if (cobaltErr.forPerson) throw cobaltErr;
      console.warn("[yt-download] Cobalt failed:", cobaltErr.message);
      lastError = cobaltErr;
      return null;
    }
  };

  if (preferCobalt) {
    console.log(
      cobaltOnly
        ? "[yt-download] Cobalt-only mode (Render / YT_DL_COBALT_ONLY)"
        : "[yt-download] Prefer Cobalt first",
    );
    console.log(`[yt-download] Cobalt URL: ${cobaltUrl}`);
    const cobaltResult = await tryCobalt();
    if (cobaltResult) return cobaltResult;

    if (onRender) {
      const detail = lastError?.message || "Unknown Cobalt error";
      throw new Error(
        `Home Cobalt download failed: ${detail}. ` +
          "YouTube blocks Render directly — keep home Cobalt running and refresh the tunnel URL.",
      );
    }

    console.warn("[yt-download] Cobalt unavailable — falling back to yt-dlp");
    const ytResult = await tryYtDlp();
    if (ytResult) return ytResult;
  } else {
    const ytResult = await tryYtDlp();
    if (ytResult) return ytResult;
    const cobaltResult = await tryCobalt();
    if (cobaltResult) return cobaltResult;
  }

  // Local-dev-only: ytdl-core
  if (shouldUseYtdlCore() && ytdl.validateURL(url)) {
    const agent = getYtdlAgent();
    const filePath = path.join(
      DOWNLOAD_DIR,
      audioOnly ? `${progressId}_audio.m4a` : `${progressId}_video.mp4`,
    );
    let lastPct = 5;
    const report = (patch) => {
      if (patch.pct !== undefined && patch.pct >= lastPct) {
        lastPct = patch.pct;
      }
      updateProgress(progressId, {
        status: "running",
        ...patch,
        pct: patch.pct !== undefined ? patch.pct : lastPct,
      });
    };

    try {
      report({ stage: "downloading", pct: 5, source: "ytdl-core" });
      const info = await ytdl.getInfo(url, agent ? { agent } : undefined);
      const title = info.videoDetails?.title || (audioOnly ? "audio" : "video");
      const format = audioOnly
        ? ytdl.chooseFormat(info.formats, {
            quality: "highestaudio",
            filter: "audioonly",
          })
        : pickFormat(info.formats, height);

      if (!format) {
        throw new Error(
          audioOnly
            ? "No suitable audio format found"
            : "No suitable video format found",
        );
      }

      await downloadToFileYtdlCore(
        info,
        format,
        filePath,
        agent,
        (downloaded) => {
          const contentLength = format.contentLength
            ? Number(format.contentLength)
            : 0;
          let pct = lastPct;
          if (contentLength > 0) {
            pct = Math.min(95, Math.round((downloaded / contentLength) * 100));
          } else {
            pct = Math.min(95, lastPct + 1);
          }
          report({ stage: "downloading", pct, title, download_title: title });
        },
      );

      return { title, source: "ytdl-core", filePath };
    } catch (ytdlErr) {
      console.warn("[yt-download] ytdl-core failed:", ytdlErr.message);
      if (filePath && fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch (_) {}
      }
      lastError = ytdlErr;
    }
  }

  if (onRender && !hasCobaltUrl) {
    throw new Error(
      "YouTube blocks Render IPs. Set COBALT_API_URL to your home Cobalt tunnel and redeploy.",
    );
  }

  const msg = lastError?.message || "YouTube download failed.";
  throw new Error(
    isBotBlockError(msg) || isFormatUnavailableError(msg)
      ? formatBotBlockError()
      : msg,
  );
};

const runDownloadJob = async ({
  progressId,
  baseUrl,
  url,
  height,
  postAsWatch,
  profileId,
  audioOnly,
  youtubeId,
}) => {
  let filePath = null;
  await acquireDownloadSlot();

  try {
    updateProgress(progressId, {
      stage: "starting",
      status: "running",
      pct: 0,
    });

    const normalizedUrl = normalizeYouTubeUrl(url);

    // Always post to Watch when the user is authenticated (audio-only downloads never post to Watch)
    const shouldPostWatch =
      Boolean(profileId) && postAsWatch !== false && !audioOnly;

    // Fetch real YouTube title early for Watch caption + UI
    const oembedTitle = await fetchYouTubeTitle(normalizedUrl);
    if (oembedTitle) {
      updateProgress(progressId, {
        title: oembedTitle,
        download_title: oembedTitle,
      });
    }

    const result = await downloadVideo({
      progressId,
      url: normalizedUrl,
      height,
      audioOnly,
    });

    const looksLikeUuid = (t) =>
      /^[a-f0-9-]{16,}$/i.test(String(t || "").replace(/\s/g, ""));
    const downloadedTitle =
      result.title && !looksLikeUuid(result.title) ? result.title : null;
    const finalTitle =
      oembedTitle ||
      downloadedTitle ||
      (audioOnly ? "YouTube Audio" : "YouTube Video");
    filePath = result.filePath;

    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error("Download completed but file was not found on server");
    }

    updateProgress(progressId, {
      stage: "uploading",
      status: "running",
      pct: 96,
      title: finalTitle,
      download_title: finalTitle,
    });

    // Upload to media storage (Google Drive, or Cloudinary if Drive is off) — not served from local disk
    const uploadFolder = shouldPostWatch
      ? "watch-videos"
      : audioOnly
        ? "yt-downloads-audio"
        : "yt-downloads";
    const uploadResult = await uploadDownloadedMedia(filePath, uploadFolder, audioOnly, baseUrl, profileId);
    if (!uploadResult?.secure_url) {
      throw new Error("Failed to upload the downloaded file to media storage");
    }

    const fileUrl = uploadResult.secure_url;
    let watchPosted = false;
    let watchId = null;

    if (shouldPostWatch) {
      updateProgress(progressId, {
        stage: "uploading_watch",
        status: "running",
        pct: 98,
        title: finalTitle,
        download_title: finalTitle,
      });
      // Caption = YouTube video title
      try {
        const watch = await createWatchFromVideo(fileUrl, finalTitle, profileId, youtubeId);
        watchPosted = true;
        watchId = String(watch._id);
        console.log(
          `[yt-download] Posted Watch with caption: ${finalTitle.slice(0, 80)}`,
        );
      } catch (watchError) {
        // The Cloudinary upload is already complete, so keep the download usable
        // even if creating the Watch record fails.
        console.error("Watch post failed after video upload:", watchError);
        updateProgress(progressId, {
          stage: "watch_post_failed",
          status: "running",
          pct: 99,
          watch_error: "Could not post to Watch",
        });
      }
    }

    updateProgress(progressId, {
      stage: "completed",
      status: "completed",
      pct: 100,
      file_url: fileUrl,
      title: finalTitle,
      download_title: finalTitle,
      watch_posted: watchPosted,
      watch_id: watchId,
      watch_caption: watchPosted ? finalTitle : undefined,
      source: result.source,
      storage: uploadResult.provider || "gdrive",
      download_type: audioOnly ? "audio" : "video",
    });
  } catch (error) {
    console.error("YouTube download job failed:", error);
    updateProgress(progressId, {
      stage: "failed",
      status: "failed",
      error: failureText(error),
    });
  } finally {
    releaseDownloadSlot();
    endJob(profileId, progressId);
  }
};

const startDownloadJob = ({
  baseUrl,
  url,
  height,
  postAsWatch,
  profileId,
  audioOnly,
  youtubeId,
}) => {
  beginJob(profileId);
  const progressId = uuidv4().replace(/-/g, "");

  JOB_PROGRESS.set(progressId, {
    stage: "starting",
    status: "running",
    pct: 0,
  });

  if (isRenderHost()) {
    const bundled = getBundledYtDlpPath();
    console.log(
      "[yt-download] Node.js-only mode on Render. yt-dlp binary:",
      bundled || "checking on first download...",
    );
  }

  setImmediate(() => {
    runDownloadJob({
      progressId,
      baseUrl,
      url,
      height,
      postAsWatch,
      profileId,
      audioOnly,
      youtubeId,
    });
  });

  return progressId;
};

const decodeYoutubeHtml = (value) =>
  String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();

// Each search costs a hundredth of what Google allows us a day, and the music
// player searches while somebody types.
const takeSearch = createLimit({ windowMs: 24 * HOUR_MS, max: 100 });
const SEARCH_MEMORY_MS = 6 * HOUR_MS;
const searches = new Map(); // words -> { at, items }

const searchYouTubeVideos = async (query, maxResults = 12, profileId = null) => {
  const apiKey = String(process.env.YOUTUBE_API_KEY || "").trim();
  if (!apiKey) {
    const err = new Error("YouTube search is not configured");
    err.code = "YOUTUBE_API_KEY_MISSING";
    err.status = 503;
    throw err;
  }

  const q = String(query || "").trim().slice(0, 200);
  if (!q) {
    const err = new Error("Search query is required");
    err.status = 400;
    throw err;
  }

  const limit = Math.min(Math.max(Number(maxResults) || 12, 1), 25);

  try {
    const words = `${limit} ${q.toLowerCase()}`;
    const known = searches.get(words);
    let items = known && Date.now() - known.at < SEARCH_MEMORY_MS ? known.items : null;
    if (!items) {
      if (!takeSearch(String(profileId))) {
        throw Object.assign(new Error("That is a lot of searching for one day. Please go on tomorrow."), { status: 429 });
      }
      const { data } = await axios.get(
        "https://www.googleapis.com/youtube/v3/search",
        {
          params: {
            part: "snippet",
            type: "video",
            maxResults: limit,
            q,
            key: apiKey,
          },
          timeout: 15000,
          headers: { "User-Agent": "Connect-Server/1.0" },
        },
      );

      items = (data?.items || [])
        .filter((item) => item?.id?.videoId)
        .map((item) => {
          const videoId = item.id.videoId;
          const snippet = item.snippet || {};
          const thumbs = snippet.thumbnails || {};
          return {
            videoId,
            title: decodeYoutubeHtml(snippet.title) || "Untitled",
            channelTitle: decodeYoutubeHtml(snippet.channelTitle),
            thumbnail:
              thumbs.medium?.url ||
              thumbs.high?.url ||
              thumbs.default?.url ||
              `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            url: `https://www.youtube.com/watch?v=${videoId}`,
          };
        });
      searches.delete(words);
      searches.set(words, { at: Date.now(), items });
      if (searches.size > 500) searches.delete(searches.keys().next().value);
    }

    if (profileId && items.length && isValidId(profileId)) {
      const youtubeIds = items.map((item) => item.videoId);
      const watches = await prisma.watch.findMany({
        where: { author: String(profileId), youtubeId: { in: youtubeIds } },
        select: { id: true, caption: true, thumbnail: true, videoUrl: true, youtubeId: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      });
      const watchByYoutubeId = new Map(
        watches.map((watch) => [String(watch.youtubeId), watch]),
      );

      return {
        items: items.map((item) => {
          const watch = watchByYoutubeId.get(item.videoId);
          return watch
            ? {
                ...item,
                localWatch: {
                  _id: String(watch._id),
                  caption: watch.caption || item.title,
                  thumbnail: watch.thumbnail || item.thumbnail,
                  videoUrl: watch.videoUrl,
                  youtubeId: watch.youtubeId,
                  createdAt: watch.createdAt,
                },
              }
            : item;
        }),
      };
    }

    return { items };
  } catch (err) {
    if (!err.response && err.status) throw err;
    console.error("[yt-search] failed:", err.response?.data?.error?.message || err.message);
    // Mostly the day's searches are used up. Not a 5xx: the website and the app
    // take that for a server that is down.
    throw Object.assign(new Error("YouTube search is not available right now. Please try again later."), { status: 429 });
  }
};

module.exports = {
  DOWNLOAD_DIR,
  startDownloadJob,
  getProgress,
  isRenderHost,
  searchYouTubeVideos,
  extractYouTubeVideoId: youtubeVideoId,
  downloadViaLiveYtServer,
  shouldUseLiveYtServer,
  // Shared with the Facebook downloader (fbDownloadService)
  updateProgress,
  acquireDownloadSlot,
  releaseDownloadSlot,
  beginJob,
  endJob,
  failureText,
  uploadDownloadedMedia,
  createWatchFromVideo,
};
