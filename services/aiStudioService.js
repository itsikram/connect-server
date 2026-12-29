// Admin → AI Content Studio: turns an idea into a ready-to-publish image post,
// presenter video or text post.
//   Claude / Gemini  → caption, hashtags, video script, image prompts
//   Gemini (image)   → post images and generated presenter portraits
//   HeyGen           → talking-presenter videos (rendered asynchronously)
//   HeyGen web app   → or the admin renders the script in HeyGen with plan
//                      credits and imports the finished video (read-only API use)
// Generation runs in a small background queue; the admin panel polls the item.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { prisma, isValidId, jsonArray } = require("../utils/db");
const { storeMedia } = require("../utils/mediaStorage");
const { publicGet } = require("../utils/publicFetch");
const { ensureOfficialAccount } = require("../utils/connectOfficialAccount");
const { ensureTables, getStudioKey, resolveModels, shapeItem } = require("../utils/aiStudioStore");
const { writeContent, writeVideoCaption } = require("./aiStudio/writer");
const { getPack, STARTER_PACK_ID } = require("./aiStudio/contentPacks");
const { generateGeminiImage, ASPECT_RATIOS } = require("./aiStudio/geminiImage");
const heygen = require("./aiStudio/heygen");

const KINDS = ["image", "video", "text"];
const POLL_GAP_MS = 8000;
// Background jobs that were cut off (restart / crash) are failed after this long
const STALE_GENERATING_MS = 20 * 60 * 1000;
const STALE_RENDER_MS = 3 * 60 * 60 * 1000;
const running = new Set();
const waiting = [];
const MAX_PARALLEL = Math.max(1, Number(process.env.AI_STUDIO_CONCURRENCY) || 2);
const PRESENTERS = ["avatar", "generated", "heygen-app"];

const publicError = (error) => String(error?.message || "Generation failed").slice(0, 400);
const clampText = (value, max) => String(value ?? "").trim().slice(0, max);

/** Validated generation options from the admin form. */
const normalizeOptions = (input = {}) => {
  const kind = KINDS.includes(input.kind) ? input.kind : "image";
  const aspectRatio = ASPECT_RATIOS.has(input.aspectRatio) ? input.aspectRatio : kind === "video" ? "9:16" : "4:5";
  return {
    kind,
    idea: clampText(input.idea, 2000),
    writer: ["auto", "claude", "gemini"].includes(input.writer) ? input.writer : "auto",
    language: clampText(input.language || "English", 40),
    customLanguage: clampText(input.customLanguage, 40),
    tone: clampText(input.tone || "engaging", 60),
    format: clampText(input.format, 60),
    audience: clampText(input.audience, 200),
    instructions: clampText(input.instructions, 1000),
    maxHashtags: Math.min(8, Math.max(0, Number.isFinite(Number(input.maxHashtags)) ? Number(input.maxHashtags) : 5)),
    imageStyle: clampText(input.imageStyle || "cinematic photo", 120),
    aspectRatio: kind === "video" ? (heygen.VIDEO_ASPECTS.has(input.aspectRatio) ? input.aspectRatio : "9:16") : aspectRatio,
    variants: Math.min(4, Math.max(1, Number(input.variants) || 1)),
    headlineText: Boolean(input.headlineText),
    // avatar / generated: rendered by the HeyGen API (API credits)
    // heygen-app: the admin records the script in the HeyGen web app (plan credits)
    presenter: PRESENTERS.includes(input.presenter) ? input.presenter : "avatar",
    avatarId: clampText(input.avatarId, 128),
    voiceId: clampText(input.voiceId, 128),
    durationSec: Math.min(120, Math.max(15, Number(input.durationSec) || 40)),
    captions: input.captions !== false,
    useCaptioned: input.useCaptioned !== false,
    authorProfile: isValidId(String(input.authorProfile || "")) ? String(input.authorProfile) : "",
    autoPublish: Boolean(input.autoPublish),
  };
};

const updateItem = (id, data) => prisma.aIStudioItem.update({ where: { id }, data });

// Drive media links need this server's public address. Background jobs have no
// request, so the studio remembers it from admin requests and keeps a copy on
// each item (for jobs that finish after a restart).
let knownBase = "";
const rememberBase = (req) => {
  const { requestOrigin } = require("../utils/requestOrigin");
  const origin = req ? requestOrigin(req) : "";
  if (origin && /^https:\/\//.test(origin)) knownBase = origin;
  return knownBase;
};
const baseFor = (item) => knownBase || item?.options?.mediaBase || null;

// A rendered video has 5 to 100 MB, its poster less than one.
const MAX_SOURCE_MB = { video: 500, image: 20 };
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Copies a file from an address somebody typed, or HeyGen gave, to the disk.
 * publicGet keeps it away from this server's own network, redirects included.
 */
const downloadTo = async (filePath, sourceUrl, mimeType) => {
  const kind = mimeType.split("/")[0];
  const maxMb = MAX_SOURCE_MB[kind];
  const tooLarge = () => new Error(`The ${kind} is larger than ${maxMb} MB`);
  let response;
  try {
    response = await publicGet(sourceUrl, {
      httpsOnly: true,
      responseType: "stream",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      validateStatus: () => true,
    });
  } catch (error) {
    if (error?.status === 400) throw error; // says what is wrong with the address
    throw new Error("The link does not open. Check it in a browser.");
  }
  const type = String(response.headers?.["content-type"] || "");
  const problem =
    response.status !== 200
      ? new Error("The link does not open. Check it in a browser.")
      : type && !type.toLowerCase().startsWith(`${kind}/`) && !/octet-stream/i.test(type)
        ? new Error(`The link did not return a ${kind} file`)
        : Number(response.headers?.["content-length"]) > maxMb * 1024 * 1024
          ? tooLarge()
          : null;
  if (problem) {
    response.data.destroy();
    throw problem;
  }
  let written = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      written += chunk.length;
      callback(written > maxMb * 1024 * 1024 ? tooLarge() : null, chunk);
    },
  });
  await pipeline(response.data, counter, fs.createWriteStream(filePath));
};

/** Stores generated bytes (or a remote file) in Google Drive / Cloudinary. */
const persist = async ({ buffer, sourceUrl, mimeType, name, base }) => {
  const filePath = sourceUrl ? path.join(os.tmpdir(), `connect-studio-${crypto.randomUUID()}.part`) : undefined;
  try {
    if (sourceUrl) await downloadTo(filePath, sourceUrl, mimeType);
    const stored = await storeMedia({ buffer, filePath, mimeType, name, kind: "ai-studio", folder: "ai-studio", baseUrl: base || knownBase || null });
    if (!stored?.secure_url) throw new Error("The file could not be saved to media storage");
    return stored.secure_url;
  } finally {
    if (filePath) fs.promises.unlink(filePath).catch(() => {});
  }
};

const extFor = (mimeType) => (/jpe?g/i.test(mimeType) ? "jpg" : /webp/i.test(mimeType) ? "webp" : "png");

const imagePromptFor = (written, options) => {
  const parts = [written.imagePrompt, `Style: ${options.imageStyle}.`];
  if (options.headlineText && written.headline) {
    parts.push(`Render the headline "${written.headline}" as clean, bold, perfectly spelled typography that is easy to read on a phone, integrated into the design.`);
  } else {
    parts.push("No text, letters, captions, logos or watermarks in the image.");
  }
  parts.push("High detail, professional quality, visually striking, social-media ready.");
  return parts.join(" ");
};

const makeImages = async (written, options, model, base) => {
  const apiKey = await getStudioKey("gemini");
  const prompt = imagePromptFor(written, options);
  const results = await Promise.allSettled(
    Array.from({ length: options.variants }, async (_, index) => {
      const image = await generateGeminiImage({
        apiKey,
        model,
        prompt: index === 0 ? prompt : `${prompt} Variation ${index + 1}: a distinctly different composition and camera angle.`,
        aspectRatio: options.aspectRatio,
      });
      const url = await persist({ buffer: image.buffer, mimeType: image.mimeType, name: `ai-studio.${extFor(image.mimeType)}`, base });
      return { url, model: image.model };
    }),
  );
  const ok = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  const failed = results.filter((r) => r.status === "rejected").map((r) => r.reason);
  if (!ok.length) throw failed[0] || new Error("No image could be generated");
  return {
    images: ok.map((r) => r.url),
    model: ok[0].model,
    warning: failed.length ? `${failed.length} of ${options.variants} images failed: ${publicError(failed[0])}` : "",
  };
};

const startVideo = async (item, written, options, models) => {
  const apiKey = await getStudioKey("heygen");
  if (!apiKey) throw Object.assign(new Error("HeyGen is not configured. Add a HeyGen API key in AI Content Studio → Settings."), { status: 400 });
  let image = null;
  let presenterUrl = null;
  let imageModel = null;
  if (options.presenter === "generated") {
    await updateItem(item.id, { stage: "creating presenter" });
    const portraitPrompt = `${written.presenterPrompt || "Photorealistic head-and-shoulders portrait of a friendly fictional presenter looking straight at the camera, mouth closed, soft even light, clean background."} Photorealistic, sharp focus on a clearly visible human face, natural skin texture, no text, no logos, not a real or famous person.`;
    const portrait = await generateGeminiImage({
      apiKey: await getStudioKey("gemini"),
      model: models.geminiImage,
      prompt: portraitPrompt,
      aspectRatio: options.aspectRatio,
    });
    image = { buffer: portrait.buffer, mimeType: portrait.mimeType };
    imageModel = portrait.model;
    presenterUrl = await persist({ buffer: portrait.buffer, mimeType: portrait.mimeType, name: `ai-presenter.${extFor(portrait.mimeType)}`, base: baseFor(item) }).catch(() => null);
  } else if (!options.avatarId) {
    throw Object.assign(new Error("Pick a HeyGen avatar, or choose a generated presenter."), { status: 400 });
  }
  await updateItem(item.id, { stage: "sending to HeyGen" });
  const job = await heygen.createVideo(apiKey, {
    avatarId: options.avatarId,
    image,
    script: written.script,
    voiceId: options.voiceId,
    aspectRatio: options.aspectRatio,
    title: written.title,
    captions: options.captions,
  });
  return { job, presenterUrl, imageModel };
};

/** Runs queued generations a few at a time so provider rate limits are respected. */
const pump = () => {
  while (running.size < MAX_PARALLEL && waiting.length) {
    const id = waiting.shift();
    runGeneration(id).finally(pump);
  }
};
const enqueue = (id) => {
  if (!waiting.includes(id) && !running.has(id)) waiting.push(id);
  setImmediate(pump);
};

/** Runs the whole pipeline for a freshly created item (in the background). */
const runGeneration = async (itemId) => {
  if (running.has(itemId)) return;
  running.add(itemId);
  try {
    const item = shapeItem(await prisma.aIStudioItem.findUnique({ where: { id: itemId } }));
    if (!item) return;
    if (item.options.free) {
      await require("./freeContent").run(item, {
        update: async (data) => shapeItem(await updateItem(item.id, data)),
        persist: (file) => persist({ ...file, base: baseFor(item) }),
      });
      return;
    }
    const options = normalizeOptions({ ...item.options, kind: item.kind });
    const models = await resolveModels();

    await updateItem(item.id, { stage: options.kind === "video" ? "writing script" : "writing copy" });
    const { data: written, writer, model: writerModel } = await writeContent(options.kind, options);
    const category = written.category;
    await updateItem(item.id, {
      title: written.title,
      caption: written.caption,
      hashtags: written.hashtags,
      script: written.script || null,
      imagePrompt: written.imagePrompt || written.presenterPrompt || null,
      writer,
      writerModel,
      options: { ...item.options, category, hook: written.hook },
    });

    if (options.kind === "text") {
      await finishReady(item.id, { stage: null });
      return;
    }

    if (options.kind === "video" && options.presenter === "heygen-app") {
      // The admin records this script in the HeyGen web app (plan credits), then attaches the video
      await updateItem(item.id, { status: "awaiting", stage: null });
      return;
    }

    if (options.kind === "image") {
      await updateItem(item.id, { stage: options.variants > 1 ? `creating ${options.variants} images` : "creating image" });
      const result = await makeImages(written, options, models.geminiImage, baseFor(item));
      await finishReady(item.id, { images: result.images, imageModel: result.model, error: result.warning || null, stage: null });
      return;
    }

    const { job, presenterUrl, imageModel } = await startVideo(item, written, options, models);
    await updateItem(item.id, {
      status: "processing",
      stage: "rendering video",
      providerJobId: job.videoId,
      images: presenterUrl ? [presenterUrl] : [],
      imageModel,
      options: { ...item.options, category, hook: written.hook, heygenApi: job.api, renderStartedAt: new Date().toISOString() },
      checkedAt: new Date(),
    });
  } catch (error) {
    console.error("[ai-studio] generation failed:", error?.message || error);
    await updateItem(itemId, { status: "failed", stage: null, error: publicError(error) }).catch(() => {});
  } finally {
    running.delete(itemId);
  }
};

/** Marks an item ready, publishing it straight away when auto-publish is on. */
const finishReady = async (id, data) => {
  const updated = shapeItem(await updateItem(id, { ...data, status: "ready" }));
  if (updated.autoPublish) {
    try {
      return await publishItem(updated, {});
    } catch (error) {
      return shapeItem(await updateItem(id, { error: `Auto-publish failed: ${publicError(error)}` }));
    }
  }
  return updated;
};

const createItem = async ({ input, adminId }) => {
  await ensureTables();
  const options = normalizeOptions(input);
  if (!options.idea) throw Object.assign(new Error("Describe the idea for the content first."), { status: 400 });
  if (options.kind === "video" && options.presenter !== "heygen-app") {
    if (!(await getStudioKey("heygen"))) throw Object.assign(new Error("HeyGen is not configured. Add a HeyGen API key in Settings."), { status: 400 });
    if (options.presenter === "avatar" && !options.avatarId) throw Object.assign(new Error("Pick a HeyGen avatar."), { status: 400 });
    if (!options.voiceId) throw Object.assign(new Error("Pick a HeyGen voice."), { status: 400 });
  }
  if (options.kind !== "text" && !(await getStudioKey("gemini")) && (options.kind === "image" || options.presenter === "generated")) {
    throw Object.assign(new Error("Gemini is needed to create images. Add a Gemini API key in Settings."), { status: 400 });
  }
  const { autoPublish, authorProfile, ...stored } = options;
  const item = await prisma.aIStudioItem.create({
    data: {
      kind: options.kind,
      status: "generating",
      stage: "queued",
      prompt: options.idea,
      title: options.idea.slice(0, 120),
      options: { ...stored, mediaBase: knownBase || undefined },
      author: authorProfile || null,
      autoPublish,
      createdBy: adminId ? String(adminId) : null,
    },
  });
  enqueue(item.id);
  return shapeItem(item);
};

/** Puts a free photo or video (services/freeContent) in the queue. */
const createFreeItem = async ({ kind, createdBy, title, author, options }) => {
  const item = await prisma.aIStudioItem.create({
    data: {
      kind,
      status: "generating",
      stage: "queued",
      title,
      options: { ...options, mediaBase: knownBase || undefined },
      author: isValidId(String(author || "")) ? String(author) : null,
      createdBy,
    },
  });
  enqueue(item.id);
  return shapeItem(item);
};

/** Checks a HeyGen render and saves the finished video. Safe to call often. */
const refreshVideo = async (row, { force = false } = {}) => {
  const item = shapeItem(row);
  if (!item || item.status !== "processing" || !item.providerJobId) return item;
  if (!force && item.checkedAt && Date.now() - new Date(item.checkedAt).getTime() < POLL_GAP_MS) return item;
  // Claim the check so parallel polls (or servers) do not save the video twice
  const claim = await prisma.aIStudioItem.updateMany({
    where: {
      id: item.id,
      status: "processing",
      OR: [{ stage: null }, { stage: { not: "saving video" } }],
      ...(force ? {} : { AND: [{ OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(Date.now() - POLL_GAP_MS) } }] }] }),
    },
    data: { checkedAt: new Date() },
  });
  if (!claim.count) return item;
  try {
    const apiKey = await getStudioKey("heygen");
    const status = await heygen.getVideo(apiKey, item.providerJobId, item.options.heygenApi || "v3");
    if (status.status === "failed") {
      return shapeItem(await updateItem(item.id, { status: "failed", stage: null, error: status.error }));
    }
    if (status.status !== "completed" || !status.videoUrl) {
      if (Date.now() - new Date(item.options.renderStartedAt || item.createdAt).getTime() > STALE_RENDER_MS) {
        return shapeItem(await updateItem(item.id, { status: "failed", stage: null, error: "HeyGen did not finish the render in time" }));
      }
      return shapeItem(await prisma.aIStudioItem.findUnique({ where: { id: item.id } }));
    }
    await updateItem(item.id, { stage: "saving video" });
    const imported = item.options.source === "heygen-import";
    const sourceVideo = imported && item.options.useCaptioned !== false && status.captionedVideoUrl ? status.captionedVideoUrl : status.videoUrl;
    let videoUrl = sourceVideo;
    let thumbnailUrl = status.thumbnailUrl;
    let warning = null;
    try {
      videoUrl = await persist({ sourceUrl: sourceVideo, mimeType: "video/mp4", name: "ai-studio.mp4", base: baseFor(item) });
      if (status.thumbnailUrl) {
        thumbnailUrl = await persist({ sourceUrl: status.thumbnailUrl, mimeType: "image/jpeg", name: "ai-studio-thumb.jpg", base: baseFor(item) }).catch(() => status.thumbnailUrl);
      }
    } catch (error) {
      console.warn("[ai-studio] could not copy the HeyGen video:", error?.message || error);
      warning = "The video could not be copied to Google Drive / Cloudinary, so it uses HeyGen's temporary link, which expires. Set up media storage and try again before publishing.";
    }
    const copy = item.caption ? {} : await captionForVideo(item, { title: status.title, subtitleUrl: status.subtitleUrl });
    return await finishReady(item.id, {
      ...copy,
      videoUrl,
      thumbnailUrl: thumbnailUrl || jsonArray(item.images)[0] || null,
      stage: null,
      error: warning,
      options: { ...item.options, ...(copy.options || {}), duration: status.duration },
    });
  } catch (error) {
    // Network / HeyGen hiccup: keep waiting, the next poll tries again
    await updateItem(item.id, { stage: "rendering video" }).catch(() => {});
    console.warn("[ai-studio] HeyGen status check failed:", error?.message || error);
    return shapeItem(await prisma.aIStudioItem.findUnique({ where: { id: item.id } }));
  }
};

const badRequest = (message, status = 400) => Object.assign(new Error(message), { status });

/** SRT / VTT subtitles → plain transcript text. */
const subtitlesToText = (text) =>
  String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\d+$/.test(line) && !/-->/.test(line) && !/^WEBVTT/i.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .slice(0, 4000);

/** Writes a caption for an imported video that has none. Never throws. */
const captionForVideo = async (item, { title, subtitleUrl } = {}) => {
  try {
    await updateItem(item.id, { stage: "writing caption" });
    let transcript = item.script || "";
    if (!transcript && subtitleUrl) {
      const response = await publicGet(subtitleUrl, {
        responseType: "text",
        timeout: 20000,
        maxContentLength: 2 * 1024 * 1024,
        validateStatus: () => true,
      });
      if (response.status < 400) transcript = subtitlesToText(response.data);
    }
    const options = normalizeOptions({ ...item.options, kind: "video" });
    const { data, writer, model } = await writeVideoCaption({ ...options, title: title || item.title, transcript, notes: item.prompt });
    return {
      title: data.title,
      caption: data.caption,
      hashtags: data.hashtags,
      writer,
      writerModel: model,
      options: { category: data.category, hook: data.hook },
    };
  } catch (error) {
    console.warn("[ai-studio] caption for imported video failed:", error?.message || error);
    return { caption: title || item.title || "", title: title || item.title };
  }
};

/** Copies a video from a direct file link into storage and finishes the item. */
const importDirect = async (itemId) => {
  const item = shapeItem(await prisma.aIStudioItem.findUnique({ where: { id: itemId } }));
  if (!item || item.status !== "processing") return;
  try {
    const videoUrl = await persist({ sourceUrl: item.options.importUrl, mimeType: "video/mp4", name: "ai-studio-import.mp4", base: baseFor(item) });
    let thumbnailUrl = null;
    try {
      const generateThumbnail = require("../utils/generateThumbnail");
      thumbnailUrl = (await generateThumbnail(videoUrl))?.secure_url || null;
    } catch (_) {
      // Watch shows the video without a poster frame
    }
    const copy = item.caption ? {} : await captionForVideo(item, {});
    await finishReady(item.id, { ...copy, videoUrl, thumbnailUrl, stage: null, error: null, options: { ...item.options, ...(copy.options || {}) } });
  } catch (error) {
    await updateItem(item.id, { status: "failed", stage: null, error: `Could not copy the video: ${publicError(error)}` }).catch(() => {});
  }
};

/**
 * Brings a finished video into an item: a HeyGen video id / link (read through
 * the API key, which spends no credits) or a direct https link to the file.
 */
const startImport = async (row, link, { useCaptioned = true } = {}) => {
  const item = shapeItem(row);
  const parsed = heygen.parseHeygenLink(link);
  if (!parsed) throw badRequest("Paste a HeyGen video link or ID, or a direct https link to the video file.");
  const base = { ...item.options, useCaptioned: useCaptioned !== false, renderStartedAt: new Date().toISOString() };
  if (parsed.videoId) {
    const apiKey = await getStudioKey("heygen");
    if (!apiKey) throw badRequest("Add your HeyGen API key in Settings so the studio can find the video. Reading a video uses no credits.");
    try {
      await heygen.getVideo(apiKey, parsed.videoId, "v3");
    } catch (error) {
      if (error.status === 404 || error.status === 403) {
        throw badRequest("HeyGen didn't return that video for this API key. Check the link, or paste the video's download link instead.");
      }
      throw error;
    }
    const updated = await updateItem(item.id, {
      status: "processing",
      stage: "importing video",
      providerJobId: parsed.videoId,
      options: { ...base, source: "heygen-import", heygenApi: "v3" },
      error: null,
      checkedAt: null,
    });
    setImmediate(() => refreshVideo(updated, { force: true }).catch(() => {}));
    return shapeItem(updated);
  }
  const updated = await updateItem(item.id, {
    status: "processing",
    stage: "importing video",
    providerJobId: null,
    options: { ...base, source: "link-import", importUrl: parsed.directUrl },
    error: null,
  });
  setImmediate(() => importDirect(item.id));
  return shapeItem(updated);
};

/** Attaches the HeyGen-app render to a script item ("needs video"). */
const attachVideo = async (row, { link, useCaptioned } = {}) => {
  const item = shapeItem(row);
  if (item.kind !== "video") throw badRequest("Only video items can take a video");
  if (!["awaiting", "failed", "ready"].includes(item.status)) throw badRequest("This item is busy or already published", 409);
  return startImport(item, link, { useCaptioned });
};

/** A new library item from a video already made in HeyGen (or any video link). */
const importVideo = async ({ input = {}, adminId }) => {
  await ensureTables();
  const options = normalizeOptions({ ...input, kind: "video", presenter: "heygen-app", idea: input.notes || input.idea || "" });
  const { autoPublish, authorProfile, ...stored } = options;
  const item = await prisma.aIStudioItem.create({
    data: {
      kind: "video",
      status: "processing",
      stage: "importing video",
      prompt: options.idea || null,
      title: "Imported video",
      options: { ...stored, imported: true, mediaBase: knownBase || undefined },
      author: authorProfile || null,
      autoPublish,
      createdBy: adminId ? String(adminId) : null,
    },
  });
  try {
    return await startImport(item, input.link, { useCaptioned: input.useCaptioned });
  } catch (error) {
    await updateItem(item.id, { status: "deleted", stage: null }).catch(() => {});
    throw error;
  }
};

/** Queues every brief of a content pack as a library item. */
const createPack = async ({ packId, adminId, overrides = {} }) => {
  await ensureTables();
  const pack = getPack(packId);
  if (!pack) throw badRequest("Unknown content pack", 404);
  const { loadStudioSettings } = require("../utils/aiStudioStore");
  const defaults = (await loadStudioSettings()).defaults || {};
  const created = [];
  for (const brief of pack.briefs) {
    const options = normalizeOptions({
      writer: overrides.writer || defaults.writer,
      language: overrides.language || defaults.language,
      ...brief,
      authorProfile: overrides.authorProfile || defaults.authorProfile,
    });
    const { autoPublish, authorProfile, ...stored } = options;
    const item = await prisma.aIStudioItem.create({
      data: {
        kind: options.kind,
        status: "generating",
        stage: "queued",
        prompt: options.idea,
        title: options.idea.slice(0, 120),
        options: { ...stored, pack: pack.id, mediaBase: knownBase || undefined },
        author: authorProfile || null,
        autoPublish: false,
        // Marks pack items so the automatic starter pack never runs twice
        createdBy: `pack:${pack.id}`,
      },
    });
    enqueue(item.id);
    created.push(shapeItem(item));
  }
  return created;
};

// The starter pack is generated once, automatically, as soon as a writer and
// Gemini images are configured. Deleting its items never brings them back.
let starterDone = false;
const maybeRunStarterPack = async () => {
  if (starterDone || process.env.AI_STUDIO_STARTER_PACK === "false") return;
  const hasWriter = Boolean((await getStudioKey("claude")) || (await getStudioKey("gemini")));
  if (!hasWriter || !(await getStudioKey("gemini"))) return;
  // Without a request yet, Drive links may have no base address: wait for one
  try {
    const { isDriveStorageEnabled, resolveMediaBase } = require("../utils/googleDrive");
    if (await isDriveStorageEnabled()) await resolveMediaBase(knownBase || null);
  } catch (_) {
    return;
  }
  starterDone = true;
  try {
    // Counts deleted items too, so removing the pack never regenerates it
    if (await prisma.aIStudioItem.count({ where: { createdBy: `pack:${STARTER_PACK_ID}` } })) return;
    const items = await createPack({ packId: STARTER_PACK_ID, adminId: null });
    console.log(`[ai-studio] generating the starter content pack (${items.length} items)`);
  } catch (error) {
    starterDone = false;
    console.warn("[ai-studio] starter pack not started:", error?.message || error);
  }
};

const getItem = async (id, { refresh = true } = {}) => {
  if (!/^[a-z0-9]{10,32}$/i.test(String(id || ""))) return null;
  await ensureTables();
  const row = await prisma.aIStudioItem.findUnique({ where: { id: String(id) } });
  if (!row || row.status === "deleted") return null;
  return refresh ? refreshVideo(row) : shapeItem(row);
};

const listItems = async ({ status, kind, take = 60 } = {}) => {
  await ensureTables();
  const where = { status: { not: "deleted" } };
  if (status && status !== "all") where.status = String(status);
  if (KINDS.includes(kind)) where.kind = kind;
  const rows = await prisma.aIStudioItem.findMany({ where, orderBy: { createdAt: "desc" }, take: Math.min(200, Number(take) || 60) });
  return rows.map(shapeItem);
};

const editItem = async (id, body = {}) => {
  const item = await getItem(id, { refresh: false });
  if (!item) return null;
  const data = {};
  if (typeof body.title === "string") data.title = clampText(body.title, 180);
  if (typeof body.caption === "string") data.caption = clampText(body.caption, 3000);
  if (Array.isArray(body.hashtags)) {
    data.hashtags = body.hashtags.map((tag) => String(tag).replace(/^#+/, "").replace(/\s+/g, "")).filter(Boolean).slice(0, 12);
  }
  if (typeof body.script === "string" && item.kind === "video") data.script = clampText(body.script, 4800);
  if (body.authorProfile !== undefined) data.author = isValidId(String(body.authorProfile || "")) ? String(body.authorProfile) : null;
  if (Array.isArray(body.images) && item.kind === "image") {
    // Reorder / drop images; only URLs that already belong to this item are kept
    const allowed = new Set(item.images);
    const images = body.images.map(String).filter((url) => allowed.has(url));
    if (images.length) data.images = images;
  }
  return shapeItem(await updateItem(item.id, data));
};

const captionWithTags = (item) => {
  const tags = jsonArray(item.hashtags).filter(Boolean);
  const caption = String(item.caption || "").trim();
  const missing = tags.filter((tag) => !caption.toLowerCase().includes(`#${String(tag).toLowerCase()}`));
  return `${caption}${missing.length ? `\n\n${missing.map((tag) => `#${tag}`).join(" ")}` : ""}`;
};

const resolveAuthor = async (preferred) => {
  if (preferred && isValidId(preferred)) {
    const profile = await prisma.profile.findUnique({ where: { id: preferred }, select: { id: true } });
    if (profile) return profile.id;
  }
  const official = await ensureOfficialAccount();
  return String(official._id ?? official.id);
};

/**
 * Publishes an item: image / text → a feed post, video → a Watch video.
 * `imageIndex` picks one image; `allImages` posts every image as a gallery.
 */
const publishItem = async (row, { imageIndex, allImages = false, authorProfile } = {}) => {
  const item = shapeItem(row);
  if (item.status === "published") return item;
  if (!["ready", "scheduled"].includes(item.status)) throw Object.assign(new Error("Only finished content can be published"), { status: 400 });
  const author = await resolveAuthor(authorProfile || item.author);
  const caption = captionWithTags(item);
  const category = item.options?.category || "general";
  const tagList = jsonArray(item.hashtags).map((tag) => String(tag).toLowerCase()).slice(0, 12);
  const { enqueueCategorization } = require("./contentCategorizationQueue");

  if (item.kind === "video") {
    if (!item.videoUrl) throw Object.assign(new Error("The video is not ready yet"), { status: 400 });
    const watch = await prisma.watch.create({
      data: {
        caption,
        videoUrl: item.videoUrl,
        thumbnail: item.thumbnailUrl || item.images[0] || "",
        author,
        audience: 1,
        feeling: "",
      },
    });
    enqueueCategorization(watch.id, "watch");
    return shapeItem(await updateItem(item.id, { status: "published", publishedType: "watch", publishedId: watch.id, publishedAt: new Date(), author }));
  }

  let photos = null;
  let gallery = [];
  if (item.kind === "image") {
    if (!item.images.length) throw Object.assign(new Error("This item has no images"), { status: 400 });
    const index = Math.min(item.images.length - 1, Math.max(0, Number(imageIndex) || 0));
    photos = item.images[index];
    if (allImages) gallery = item.images.filter((_, i) => i !== index);
  }
  const post = await prisma.post.create({
    data: {
      caption,
      photos,
      gallery,
      hashtags: tagList,
      author,
      audience: 1,
      source: "ai-studio",
      type: photos ? "image" : "post",
      aiCategories: [category],
      aiContentHash: crypto.createHash("sha256").update(caption).digest("hex"),
    },
  });
  enqueueCategorization(post.id, "post");
  return shapeItem(await updateItem(item.id, { status: "published", publishedType: "post", publishedId: post.id, publishedAt: new Date(), author }));
};

/** Takes published content back off the feed; the item stays in the library. */
const unpublishItem = async (row) => {
  const item = shapeItem(row);
  if (item.status !== "published") return item;
  if (item.publishedType === "watch" && item.publishedId) await prisma.watch.deleteMany({ where: { id: item.publishedId } });
  if (item.publishedType === "post" && item.publishedId) await prisma.post.deleteMany({ where: { id: item.publishedId } });
  return shapeItem(await updateItem(item.id, { status: "ready", publishedType: null, publishedId: null, publishedAt: null }));
};

/** Runs the pipeline again with the same (optionally changed) options. */
const regenerateItem = async (row, overrides = {}) => {
  const item = shapeItem(row);
  if (item.status === "generating" || item.status === "processing") {
    throw Object.assign(new Error("This item is still being generated"), { status: 409 });
  }
  if (item.status === "published") throw Object.assign(new Error("Unpublish it before regenerating"), { status: 409 });
  if (item.options?.imported) throw badRequest("Imported videos can't be regenerated — edit the caption instead.", 409);
  const options = normalizeOptions({ ...item.options, kind: item.kind, idea: item.prompt, ...overrides });
  const { autoPublish, authorProfile, ...stored } = options;
  await updateItem(item.id, {
    status: "generating",
    stage: "queued",
    prompt: options.idea || item.prompt,
    options: { ...stored, mediaBase: knownBase || item.options?.mediaBase || undefined },
    error: null,
    images: [],
    videoUrl: null,
    thumbnailUrl: null,
    providerJobId: null,
    checkedAt: null,
  });
  enqueue(item.id);
  return getItem(item.id, { refresh: false });
};

const deleteItem = async (row) => {
  const item = shapeItem(row);
  await updateItem(item.id, { status: "deleted", stage: null });
  return { ok: true };
};

/** Background tick: finishes HeyGen renders and fails jobs that were cut off. */
const tick = async () => {
  await ensureTables();
  await maybeRunStarterPack();
  await require("./freeContent").postDue().catch((error) => console.warn("[free-content] not posted:", error?.message || error));
  const processing = await prisma.aIStudioItem.findMany({ where: { status: "processing" }, take: 20, orderBy: { updatedAt: "asc" } });
  for (const row of processing) await refreshVideo(row).catch(() => {});
  // A save that was cut off mid-copy: let the next check try again
  await prisma.aIStudioItem.updateMany({
    where: { status: "processing", stage: "saving video", updatedAt: { lt: new Date(Date.now() - 15 * 60 * 1000) } },
    data: { stage: "rendering video", checkedAt: null },
  });
  await prisma.aIStudioItem.updateMany({
    where: {
      status: "generating",
      updatedAt: { lt: new Date(Date.now() - STALE_GENERATING_MS) },
      id: { notIn: [...waiting, ...running] },
    },
    data: { status: "failed", stage: null, error: "Generation was interrupted (server restart). Regenerate to try again." },
  });
};

module.exports = {
  rememberBase,
  normalizeOptions,
  createItem,
  createFreeItem,
  importVideo,
  attachVideo,
  createPack,
  maybeRunStarterPack,
  subtitlesToText,
  runGeneration,
  refreshVideo,
  getItem,
  listItems,
  editItem,
  publishItem,
  unpublishItem,
  regenerateItem,
  deleteItem,
  captionWithTags,
  imagePromptFor,
  tick,
};
