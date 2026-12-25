// Admin → AI Posts: finished social media posts, words and pictures, from a
// brief the admin writes or, on a schedule, from the automation settings.
//   services/socialPosts/writer    caption, picture text, photo brief
//   services/socialPosts/pictures  the photo (Gemini, ChatGPT, own service, free)
//   services/socialPosts/designer  headline posters, tips, quotes, swipe sets
// Posts are made in the background; the admin panel polls until they are ready.
const crypto = require("crypto");
const { prisma, isValidId, jsonArray, jsonObject } = require("../utils/db");
const { ensureOfficialAccount } = require("../utils/connectOfficialAccount");
const { loadPostStyle, savePostStyle } = require("../utils/aiStudioStore");
const { storeMedia } = require("../utils/mediaStorage");
const { FORMATS, IMAGE_SOURCES, WRITERS, normalizeBrief } = require("./socialPosts/options");
const { fittingFormat, pictureText, suggestIdeas, uniqueTags, writePosts } = require("./socialPosts/writer");
const { download, makePhoto, photoPrompt } = require("./socialPosts/pictures");
const { renderPost } = require("./socialPosts/designer");

const DEFAULT_CATEGORIES = ["technology", "ai", "programming", "business", "education", "lifestyle"];
const DEFAULT_TYPES = ["educational", "discussion", "funny", "tip", "industry-insight"];
const MAX_CAPTION = 3000;
const MAX_PARALLEL = 2;
// A post still "generating" after this long was cut off by a restart
const STALE_MS = 15 * 60 * 1000;

const httpError = (status, message) => Object.assign(new Error(message), { status });
const publicError = (error) => String(error?.message || "The post could not be made").slice(0, 300);

const splitList = (value) =>
  (Array.isArray(value) ? value : String(value || "").split(/[,\n]/))
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 50);

// ---- Automation settings ----

/** The look and purpose of scheduled posts: the part of a brief that stays the same. */
const normalizeStyle = (input = {}) => {
  const { goal, platform, length, audience, callToAction, link, format, aspectRatio, theme, brandName, showBrand } = normalizeBrief(input);
  return { goal, platform, length, audience, callToAction, link, format, aspectRatio, theme, brandName, showBrand };
};

const normalizeConfig = (input = {}) => ({
  enabled: Boolean(input.enabled),
  categories: splitList(input.categories).length ? splitList(input.categories) : DEFAULT_CATEGORIES,
  customCategories: splitList(input.customCategories),
  authorProfiles: (Array.isArray(input.authorProfiles) ? input.authorProfiles : [])
    .map((id) => String(id))
    .filter((id) => isValidId(id))
    .slice(0, 50),
  topics: splitList(input.topics),
  keywords: splitList(input.keywords),
  excludedTopics: splitList(input.excludedTopics),
  contentThemes: splitList(input.contentThemes),
  customInstructions: String(input.customInstructions || "").slice(0, 2000),
  language: String(input.language || "English").slice(0, 40),
  customLanguage: String(input.customLanguage || "").slice(0, 40),
  tone: String(input.tone || "natural").slice(0, 40),
  contentTypes: splitList(input.contentTypes).length ? splitList(input.contentTypes) : DEFAULT_TYPES,
  useUserPreferences: input.useUserPreferences !== false,
  useEngagementSignals: input.useEngagementSignals !== false,
  useRecentTrends: input.useRecentTrends !== false,
  imageEnabled: input.imageEnabled !== false,
  imageProvider: IMAGE_SOURCES[input.imageProvider] ? input.imageProvider : "auto",
  imageStyle: String(input.imageStyle || "natural editorial photo").slice(0, 120),
  includeHashtags: input.includeHashtags !== false,
  maxHashtags: Math.min(8, Math.max(0, Number(input.maxHashtags) || 4)),
  postsPerDay: Math.min(10, Math.max(1, Number(input.postsPerDay) || 1)),
  schedule: (Array.isArray(input.schedule) ? input.schedule : ["09:00"])
    .filter((time) => /^\d{2}:\d{2}$/.test(String(time)) && Number(time.slice(0, 2)) < 24 && Number(time.slice(3)) < 60)
    .slice(0, 10),
  timezone: String(input.timezone || "UTC").slice(0, 60),
  autoPublish: Boolean(input.autoPublish),
  paused: Boolean(input.paused),
  maxAttemptsPerRun: Math.min(3, Math.max(1, Number(input.maxAttemptsPerRun) || 2)),
  provider: WRITERS[input.provider] ? input.provider : "auto",
  model: String(input.model || "").slice(0, 100),
  style: normalizeStyle(jsonObject(input.style)),
});

const getConfig = async () => {
  const [existing, style] = await Promise.all([
    prisma.aIAutoPostConfig.findUnique({ where: { singletonKey: "default" } }),
    loadPostStyle(),
  ]);
  return normalizeConfig({ ...(existing || {}), style });
};

/** Saves the settings. `style` has no column of its own: see aiStudioStore. */
const saveConfig = async (input, adminId) => {
  // An older admin page does not know `style` yet and must not reset it.
  const style = input?.style ? input.style : await loadPostStyle();
  const { style: cleanStyle, ...columns } = normalizeConfig({ ...input, style });
  const data = { ...columns, updatedBy: adminId ? String(adminId) : null };
  await prisma.aIAutoPostConfig.upsert({
    where: { singletonKey: "default" },
    create: { singletonKey: "default", ...data },
    update: data,
  });
  await savePostStyle(cleanStyle);
  return { ...columns, style: cleanStyle };
};

// ---- What to write about ----

const getPersonalizationContext = async (config) => {
  const context = { preferredCategories: [], preferredTopics: [], recentTopics: [], previousTopics: [] };
  if (config.useUserPreferences || config.useEngagementSignals) {
    // Interests of the most active people together, never of one person.
    const profiles = await prisma.userInterestProfile.findMany({
      orderBy: [{ interactionCount: "desc" }, { updatedAt: "desc" }],
      select: { categories: true },
      take: 50,
    });
    const totals = new Map();
    for (const { categories } of profiles) {
      for (const [name, score] of Object.entries(jsonObject(categories))) {
        if (Number(score) > 0) totals.set(name, (totals.get(name) || 0) + Number(score));
      }
    }
    context.preferredCategories = [...totals].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name]) => name);
  }
  if (config.useRecentTrends) {
    const recent = await prisma.post.findMany({
      where: { source: { not: "ai-auto-post" }, createdAt: { gte: new Date(Date.now() - 14 * 86400000) } },
      select: { id: true, aiCategories: true },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    context.recentTopics = [...new Set(recent.flatMap((item) => jsonArray(item.aiCategories)).map(String))].slice(0, 12);
  }
  const previous = await prisma.aIGeneratedPost.findMany({
    where: { status: { in: ["draft", "published"] } },
    orderBy: { generatedAt: "desc" },
    take: 30,
    select: { id: true, topic: true },
  });
  context.previousTopics = previous.map((item) => item.topic);
  return context;
};

const pick = (list) => list[Math.floor(Math.random() * list.length)];

/** One scheduled post's brief: a category and kind of post from the settings. */
const briefFromConfig = (config) => {
  const contentType = pick(config.contentTypes);
  return normalizeBrief({
    ...config.style,
    category: pick([...config.categories, ...config.customCategories]),
    tone: config.tone,
    language: config.language,
    customLanguage: config.customLanguage,
    instructions: [`Kind of post: ${contentType}.`, config.customInstructions].filter(Boolean).join(" "),
    maxHashtags: config.includeHashtags ? config.maxHashtags : 0,
    writer: config.provider,
    model: config.model,
    imageSource: config.imageProvider,
    imageStyle: config.imageStyle,
    format: config.imageEnabled ? config.style.format : "text",
  });
};

const writerContext = (config, signals) => ({
  topics: config.topics,
  keywords: config.keywords,
  themes: config.contentThemes,
  excluded: config.excludedTopics,
  interests: [...new Set([...signals.preferredCategories, ...signals.recentTopics])],
  recent: signals.previousTopics,
});

const plainText = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();

const isDuplicate = async (post) => {
  const recent = await prisma.aIGeneratedPost.findMany({
    where: { status: { in: ["draft", "published"] }, generatedAt: { gte: new Date(Date.now() - 30 * 86400000) } },
    select: { id: true, caption: true, topic: true },
  });
  return recent.some((item) => plainText(item.topic) === plainText(post.topic) || plainText(item.caption) === plainText(post.caption));
};

// ---- Stored posts ----

const DESIGN_FIELDS = ["format", "altText", "eyebrow", "headline", "subline", "quote", "points", "closing"];
const designOf = (post) => Object.fromEntries(DESIGN_FIELDS.map((field) => [field, post[field]]));

/** Row → what the admin panel works with. Older rows have a picture and no design. */
const shapePost = (row) => {
  if (!row) return row;
  const { brief, design, images, photoUrl, imageSource, stage } = jsonObject(row.personalization);
  return {
    ...row,
    hashtags: jsonArray(row.hashtags),
    images: jsonArray(images).length ? jsonArray(images) : row.imageUrl ? [row.imageUrl] : [],
    brief: brief ? normalizeBrief(brief) : null,
    design: design || null,
    photoUrl: photoUrl || null,
    imageSource: imageSource || null,
    stage: row.status === "generating" ? stage || "writing" : null,
  };
};

const findPost = async (id) =>
  isValidId(id) ? shapePost(await prisma.aIGeneratedPost.findUnique({ where: { id: String(id) } })) : null;

/** Saves columns and, merged into the stored JSON, everything that has none. */
const savePost = async (id, columns, extra) => {
  const data = { ...columns };
  if (extra) {
    const row = await prisma.aIGeneratedPost.findUnique({ where: { id }, select: { personalization: true } });
    data.personalization = { ...jsonObject(row?.personalization), ...extra };
  }
  return shapePost(await prisma.aIGeneratedPost.update({ where: { id }, data }));
};

const failStale = () =>
  prisma.aIGeneratedPost.updateMany({
    where: { status: "generating", updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
    data: { status: "failed", error: "The server restarted before the post was finished. Make it again." },
  });

const resolveAuthor = async (ids = []) => {
  const wanted = ids.filter((id) => id && isValidId(id));
  const profiles = wanted.length ? await prisma.profile.findMany({ where: { id: { in: wanted } }, select: { id: true } }) : [];
  if (profiles.length) return String(pick(profiles).id);
  const official = await ensureOfficialAccount();
  return String(official._id ?? official.id);
};

// ---- Pictures ----

const store = async (buffer, name, mimeType = "image/jpeg") => {
  // The studio remembers this server's public address for media links
  const base = require("./aiStudioService").rememberBase();
  const stored = await storeMedia({ buffer, mimeType, name, kind: "ai-image", folder: "ai-auto-posts", baseUrl: base || null });
  if (!stored?.secure_url) throw new Error("The picture could not be saved to media storage");
  return stored.secure_url;
};

/**
 * Makes and stores the pictures of a post. `photoUrl` reuses a photo that was
 * made before. Never throws: a post without a picture is still a draft.
 */
const makePictures = async (post, brief, { photoUrl = null, change = "" } = {}) => {
  const result = { design: designOf(post), images: [], photoUrl, imageSource: null, imagePrompt: post.imagePrompt || "", imageStatus: "disabled", imageError: null };
  if (post.format === "text") return { ...result, photoUrl: null };
  const notes = [];
  let look = post;
  try {
    let photo = null;
    if (photoUrl) {
      photo = (await download(photoUrl)).buffer;
    } else if (FORMATS[post.format].photo && brief.imageSource !== "design") {
      const prompt = [photoPrompt(post, brief), change ? `Important: ${change}` : ""].filter(Boolean).join(" ");
      try {
        // A tips card shows its photo as a wide strip, or a tall one on a wide card
        const besideTips = brief.aspectRatio === "16:9" ? "4:5" : "16:9";
        const aspectRatio = post.format === "tips" ? besideTips : brief.aspectRatio;
        const made = await makePhoto({ prompt, aspectRatio, source: brief.imageSource });
        photo = made.buffer;
        result.imageSource = made.provider;
        result.photoUrl = await store(photo, `photo.${/png/.test(made.mimeType) ? "png" : /webp/.test(made.mimeType) ? "webp" : "jpg"}`, made.mimeType);
        if (brief.imageSource !== "auto" && made.provider !== brief.imageSource) {
          notes.push(`The photo came from ${IMAGE_SOURCES[made.provider]}, because the chosen service gave none.`);
        }
      } catch (error) {
        console.warn("[ai-auto-post] no photo:", error?.message || error);
        notes.push(`No photo: ${publicError(error)}`);
      }
    }
    // A plain photo post without its photo becomes a poster on a designed background
    if (!photo && post.format === "photo" && post.headline) look = { ...post, format: "poster" };
    const { pictures, warning } = await renderPost(look, brief, photo);
    if (warning) notes.push(warning);
    result.images = await Promise.all(pictures.map((buffer, index) => store(buffer, `post-${index + 1}.jpg`)));
  } catch (error) {
    console.warn("[ai-auto-post] pictures failed:", error?.message || error);
    notes.unshift(`Pictures: ${publicError(error)}`);
  }
  return {
    ...result,
    design: designOf(look),
    imageStatus: result.images.length ? "ready" : "failed",
    imageError: notes.join(" ").slice(0, 600) || null,
  };
};

const saveFinished = (id, { post, written, brief, pictures, status, extra = {} }) => {
  const { design, images, photoUrl, imageSource, imagePrompt, imageStatus, imageError } = pictures;
  return savePost(
    id,
    {
      topic: post.topic,
      category: post.category,
      caption: post.caption,
      hashtags: post.hashtags,
      contentType: design.format,
      imagePrompt: imagePrompt || null,
      imageUrl: images[0] || null,
      imageStatus,
      imageError,
      ...(written ? { provider: written.provider, model: written.model } : {}),
      status,
      error: null,
    },
    { brief, design, images, photoUrl, imageSource, stage: null, ...extra },
  );
};

// ---- Making posts ----

let active = 0;
const waiting = [];
/** Runs a job when fewer than MAX_PARALLEL are running, so AI services are not flooded. */
const queued = async (job) => {
  if (active >= MAX_PARALLEL) await new Promise((resolve) => waiting.push(resolve));
  active += 1;
  try {
    return await job();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
};

const createRows = async ({ brief, count, author, scheduledFor = null }) =>
  Promise.all(
    Array.from({ length: count }, () =>
      prisma.aIGeneratedPost.create({
        data: {
          author,
          category: brief.category || "general",
          topic: (brief.idea || "New post").replace(/\s+/g, " ").slice(0, 180),
          language: brief.language,
          caption: "",
          hashtags: [],
          status: "generating",
          imageStatus: "pending",
          scheduledFor,
          personalization: { brief, stage: "writing" },
        },
      }),
    ),
  );

const fillRows = async (rows, { brief, config, publish }) => {
  const ids = rows.map((row) => row.id);
  try {
    // An own idea stands on its own; without one the settings and the recent posts steer.
    const signals = brief.idea ? null : await getPersonalizationContext(config);
    const context = signals ? writerContext(config, signals) : { excluded: config.excludedTopics };
    let written;
    for (let attempt = 1; ; attempt += 1) {
      written = await writePosts(brief, { count: ids.length, context });
      if (brief.idea) break;
      const fresh = [];
      for (const post of written.posts) if (!(await isDuplicate(post))) fresh.push(post);
      if (fresh.length) {
        written.posts = fresh;
        break;
      }
      if (attempt >= config.maxAttemptsPerRun) throw new Error("The AI kept writing about a topic that was posted recently. Add more topics or categories.");
      context.recent = [...written.posts.map((post) => post.topic), ...(context.recent || [])];
    }
    const extra = signals ? { categories: signals.preferredCategories, topics: signals.previousTopics.slice(0, 8) } : {};
    await Promise.all(
      ids.map(async (id, index) => {
        const post = written.posts[index];
        if (!post) {
          await prisma.aIGeneratedPost.update({ where: { id }, data: { status: "failed", error: "The AI wrote fewer posts than asked for." } });
          return;
        }
        try {
          await savePost(id, { topic: post.topic, caption: post.caption, hashtags: post.hashtags }, { stage: "picture" });
          const pictures = await makePictures(post, brief);
          await saveFinished(id, { post, written, brief, pictures, status: "draft", extra });
          if (publish) await publishPost(id);
        } catch (error) {
          await prisma.aIGeneratedPost.update({ where: { id }, data: { status: "failed", error: publicError(error) } });
        }
      }),
    );
  } catch (error) {
    console.error("[ai-auto-post] generation failed:", error?.message || error);
    await prisma.aIGeneratedPost.updateMany({ where: { id: { in: ids } }, data: { status: "failed", error: publicError(error) } }).catch(() => {});
  }
};

/** Starts `count` posts for the admin's brief and returns their rows at once. */
const startPosts = async ({ brief: input, count = 1 } = {}) => {
  const brief = normalizeBrief(input);
  const config = await getConfig();
  const author = await resolveAuthor([brief.authorProfile]);
  const rows = await createRows({ brief, count: Math.min(3, Math.max(1, Number(count) || 1)), author });
  // Errors end up on the rows
  queued(() => fillRows(rows, { brief, config, publish: false })).catch(() => {});
  return rows.map(shapePost);
};

const getIdeas = async (input) => {
  const recent = await prisma.aIGeneratedPost.findMany({
    where: { status: { in: ["draft", "published"] } },
    orderBy: { generatedAt: "desc" },
    take: 12,
    select: { id: true, topic: true },
  });
  return suggestIdeas(normalizeBrief(input), { recent: recent.map((item) => item.topic) });
};

/** Makes one post from the automation settings and waits for it (schedule, older admin pages). */
const generateAutoPost = async ({ config: rawConfig, publish = false, scheduledFor = null } = {}) => {
  const config = normalizeConfig(rawConfig || (await getConfig()));
  const brief = briefFromConfig(config);
  const rows = await createRows({ brief, count: 1, author: await resolveAuthor(config.authorProfiles), scheduledFor });
  await queued(() => fillRows(rows, { brief, config, publish: publish || config.autoPublish }));
  const post = await findPost(rows[0].id);
  if (post.status === "failed") throw httpError(502, post.error || "The post could not be made");
  return post;
};

// ---- Changing posts ----

const captionWithTags = ({ caption, hashtags = [] }) => `${caption}${hashtags.length ? `\n\n${hashtags.map((tag) => `#${tag}`).join(" ")}` : ""}`;

/** The feed post of a generated post: first picture, and the others as its gallery. */
const buildAiPostData = ({ caption, hashtags = [], imageUrl, images = [], author, category, provider, contentHash }) => {
  const [first = imageUrl || null, ...others] = images;
  return {
    caption: captionWithTags({ caption, hashtags }),
    photos: first,
    gallery: others,
    hashtags: hashtags.map((tag) => String(tag).toLowerCase()).slice(0, 12),
    author: author ? String(author) : null,
    audience: 1,
    source: "ai-auto-post",
    type: first ? "image" : "post",
    aiStatus: "ready",
    aiCategories: [category],
    aiProvider: provider || null,
    aiContentHash: contentHash || null,
    aiProcessedAt: new Date(),
  };
};

const publishPost = async (id) => {
  const item = await findPost(id);
  if (!item || item.status === "deleted") throw httpError(404, "Generated post not found");
  if (item.status === "published") return item;
  if (item.status !== "draft") throw httpError(400, "Only a finished post can be published");
  const contentHash = crypto.createHash("sha256").update(item.caption).digest("hex");
  // Claimed first, so a double click cannot publish it twice
  const claimed = await prisma.aIGeneratedPost.updateMany({ where: { id: item.id, status: "draft" }, data: { status: "published", publishedAt: new Date() } });
  if (!claimed.count) return findPost(id);
  try {
    const post = await prisma.post.create({ data: buildAiPostData({ ...item, contentHash }) });
    return await savePost(item.id, { post: post.id });
  } catch (error) {
    await prisma.aIGeneratedPost.update({ where: { id: item.id }, data: { status: "draft", publishedAt: null } });
    throw error;
  }
};

/** Keeps the feed post of a published item the same as the item. */
const syncPublished = async (item) => {
  if (item.status !== "published" || !item.post) return item;
  const { caption, photos, gallery, hashtags, type } = buildAiPostData(item);
  await prisma.post.updateMany({ where: { id: item.post }, data: { caption, photos, gallery, hashtags, type } });
  return item;
};

const LOOK_FIELDS = ["aspectRatio", "theme", "brandName", "showBrand"];

/** Saves the admin's own changes; new picture text or a new look is drawn again. */
const updatePost = async (id, patch = {}) => {
  const item = await findPost(id);
  if (!item || item.status === "deleted") throw httpError(404, "Generated post not found");
  if (item.status === "generating") throw httpError(409, "This post is still being made");
  const columns = {};
  if (patch.caption !== undefined) {
    columns.caption = String(patch.caption || "").trim().slice(0, MAX_CAPTION);
    if (!columns.caption) throw httpError(400, "The caption is empty");
  }
  if (Array.isArray(patch.hashtags)) columns.hashtags = uniqueTags(patch.hashtags).slice(0, 12);
  // No author means the official account
  if (patch.author !== undefined && item.status !== "published") columns.author = await resolveAuthor([String(patch.author || "")]);

  const wantsDesign = patch.design && typeof patch.design === "object";
  const wantsLook = patch.look && typeof patch.look === "object";
  if (!wantsDesign && !wantsLook) return syncPublished(await savePost(item.id, columns));

  const old = item.design || { format: item.images.length ? "photo" : "text", points: [] };
  const design = wantsDesign ? { ...old, ...patch.design } : { ...old };
  for (const field of ["eyebrow", "headline", "subline", "quote", "closing"]) design[field] = pictureText(design[field], 220);
  design.altText = String(design.altText || "").trim().slice(0, 300);
  design.points = jsonArray(design.points)
    .map((point) => ({ title: pictureText(point?.title, 60), text: pictureText(point?.text, 140) }))
    .filter((point) => point.title || point.text)
    .slice(0, 5);
  if (design.format !== "text") design.format = fittingFormat(design.format, design);
  const look = wantsLook ? Object.fromEntries(LOOK_FIELDS.filter((field) => patch.look[field] !== undefined).map((field) => [field, patch.look[field]])) : {};
  const brief = normalizeBrief({ ...(item.brief || {}), ...look });
  const post = { ...item, ...columns, ...design };
  // An older post's picture is the photo itself
  const photoUrl = item.photoUrl || (item.design ? null : item.imageUrl);
  const needsPhoto = FORMATS[design.format].photo && !photoUrl && !item.design;
  const pictures = await makePictures(post, needsPhoto ? brief : { ...brief, imageSource: "design" }, { photoUrl });
  if (pictures.imageStatus === "failed") throw httpError(502, pictures.imageError || "The picture could not be drawn");
  const saved = await savePost(
    item.id,
    { ...columns, contentType: pictures.design.format, imageUrl: pictures.images[0] || null, imageStatus: pictures.imageStatus, imageError: pictures.imageError },
    { brief, design: pictures.design, images: pictures.images, photoUrl: pictures.photoUrl || photoUrl, imageSource: item.imageSource },
  );
  return syncPublished(saved);
};

const PARTS = ["all", "text", "picture"];

const remake = async (item, { part, change, brief, finalStatus }) => {
  try {
    let written = null;
    let post = { ...item, ...(item.design || { format: "photo", points: [] }) };
    if (part !== "picture") {
      const config = await getConfig();
      const previous = { topic: item.topic, caption: item.caption, ...(item.design ? designOf(item.design) : {}) };
      written = await writePosts(brief, { previous, change, context: { excluded: config.excludedTopics } });
      [post] = written.posts;
      // New words keep the design they were made for, so the photo still fits
      if (part === "text" && item.design) post = { ...post, format: fittingFormat(item.design.format, post), imagePrompt: item.imagePrompt || post.imagePrompt };
      await savePost(item.id, {}, { stage: "picture" });
    }
    const pictures = await makePictures(post, brief, {
      photoUrl: part === "text" ? item.photoUrl : null,
      change: part === "picture" ? change : "",
    });
    if (part === "picture" && pictures.imageStatus === "failed") throw new Error(pictures.imageError || "No picture could be made");
    if (part === "text" && item.photoUrl) pictures.imageSource = item.imageSource;
    await saveFinished(item.id, { post, written, brief, pictures, status: finalStatus });
  } catch (error) {
    console.error("[ai-auto-post] remake failed:", error?.message || error);
    // The version from before stays as it was
    await savePost(item.id, { status: finalStatus, error: publicError(error) }, { stage: null }).catch(() => {});
  }
};

/**
 * Makes a post again: all of it, only the words or only the picture, with an
 * optional wish. A published post stays online; the new version is a new draft.
 */
const regeneratePost = async (id, { part = "all", change = "", brief: patch } = {}) => {
  let item = await findPost(id);
  if (!item || item.status === "deleted") throw httpError(404, "Generated post not found");
  if (item.status === "generating") throw httpError(409, "This post is still being made");
  const brief = normalizeBrief({ idea: item.topic, language: item.language, category: item.category, ...(item.brief || {}), ...(patch || {}) });
  if (item.status === "failed" && !item.caption) {
    const config = await getConfig();
    const row = await savePost(item.id, { status: "generating", error: null }, { brief, stage: "writing" });
    queued(() => fillRows([row], { brief, config, publish: false })).catch(() => {});
    return row;
  }
  if (item.status === "published") {
    const { id: _id, _id: _alias, post, publishedAt, createdAt, updatedAt, generatedAt, scheduledFor, personalization, images, brief: _brief, design, photoUrl, imageSource, stage, ...columns } = item;
    item = shapePost(await prisma.aIGeneratedPost.create({ data: { ...columns, status: "draft", personalization: jsonObject(personalization) } }));
  }
  const selected = PARTS.includes(part) ? part : "all";
  const row = await savePost(item.id, { status: "generating", error: null }, { stage: selected === "picture" ? "picture" : "writing" });
  queued(() => remake(item, { part: selected, change: String(change || "").trim().slice(0, 500), brief, finalStatus: "draft" })).catch(() => {});
  return row;
};

const listPosts = async ({ status, category, language, topic, take = 60 } = {}) => {
  await failStale().catch(() => {});
  const where = { status: status ? String(status) : { not: "deleted" } };
  if (category) where.category = String(category).toLowerCase();
  if (language) where.language = String(language);
  if (topic) where.topic = { contains: String(topic).slice(0, 80) };
  const rows = await prisma.aIGeneratedPost.findMany({ where, orderBy: { generatedAt: "desc" }, take: Math.min(100, Math.max(1, Number(take) || 60)) });
  return rows.map(shapePost);
};

const deletePost = async (id) => {
  const item = await findPost(id);
  if (!item) throw httpError(404, "Generated post not found");
  await prisma.aIGeneratedPost.update({ where: { id: item.id }, data: { status: "deleted" } });
  if (item.post) await prisma.post.deleteMany({ where: { id: item.post } });
};

module.exports = {
  briefFromConfig,
  buildAiPostData,
  deletePost,
  findPost,
  generateAutoPost,
  getConfig,
  getIdeas,
  getPersonalizationContext,
  listPosts,
  normalizeConfig,
  publishPost,
  regeneratePost,
  saveConfig,
  shapePost,
  startPosts,
  updatePost,
};
