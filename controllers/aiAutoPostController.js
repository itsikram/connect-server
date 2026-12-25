const { prisma, isValidId } = require("../utils/db");
const { publicAiStatus } = require("../utils/aiSettingsStore");
const posts = require("../services/aiAutoPostService");
const { WRITERS, choices } = require("../services/socialPosts/options");
const { readySources } = require("../services/socialPosts/pictures");

const WRITER_IDS = Object.keys(WRITERS).filter((id) => id !== "auto");

const fail = (res, error) => {
  const status = Number(error?.status) || 502;
  if (status >= 500) console.error("[ai-auto-post]", error?.message || error);
  // A key the AI service refused (401) must not look like the admin's own login running out
  return res.status(status === 401 || status === 403 ? 400 : status).json({ message: String(error?.message || "The post could not be made").slice(0, 300) });
};

exports.getConfig = async (req, res, next) => {
  try { return res.json(await posts.getConfig()); } catch (error) { return next(error); }
};

exports.searchAuthorProfiles = async (req, res, next) => {
  try {
    const query = String(req.query.q || "").trim();
    const ids = String(req.query.ids || "").split(",").filter((id) => isValidId(id)).slice(0, 50);
    if (query.length < 2 && !ids.length) return res.json([]);
    const where = ids.length
      ? { id: { in: ids } }
      : { OR: [{ username: { contains: query } }, { fullName: { contains: query } }, { displayName: { contains: query } }, { nickname: { contains: query } }] };
    const profiles = await prisma.profile.findMany({
      where,
      select: { id: true, username: true, fullName: true, displayName: true, nickname: true, profilePic: true, isOfficial: true, isVerified: true },
      orderBy: { fullName: "asc" },
      take: 20,
    });
    return res.json(profiles);
  } catch (error) { return next(error); }
};

exports.updateConfig = async (req, res, next) => {
  try { return res.json(await posts.saveConfig(req.body || {}, req.admin?._id)); } catch (error) { return next(error); }
};

/** The choices for a brief, and which writers and picture services are set up. */
exports.getOptions = async (req, res, next) => {
  try {
    const [status, sources] = await Promise.all([publicAiStatus(), readySources()]);
    const ready = (name) => Boolean(status.configured?.[name]) && status.enabled?.[name] !== false;
    const options = choices();
    return res.json({
      ...options,
      writers: options.writers.map((writer) => ({
        ...writer,
        ready: writer.id === "auto" ? WRITER_IDS.some(ready) : ready(writer.id),
        model: status.models?.[writer.id] || "",
      })),
      imageSources: options.imageSources.map((source) => ({ ...source, ready: ["auto", "design"].includes(source.id) || Boolean(sources[source.id]) })),
    });
  } catch (error) { return next(error); }
};

exports.ideas = async (req, res) => {
  try { return res.json({ ideas: await posts.getIdeas(req.body?.brief || {}) }); } catch (error) { return fail(res, error); }
};

exports.generateNow = async (req, res) => {
  try {
    if (req.body?.brief) return res.status(202).json(await posts.startPosts({ brief: req.body.brief, count: req.body.count }));
    // Without a brief: one post from the automation settings, finished when it answers
    const config = posts.normalizeConfig(req.body?.config || await posts.getConfig());
    return res.status(201).json(await posts.generateAutoPost({ config, publish: Boolean(req.body?.publish) }));
  } catch (error) { return fail(res, error); }
};

exports.listHistory = async (req, res, next) => {
  try {
    const { status, category, language, topic, limit } = req.query;
    return res.json(await posts.listPosts({ status, category, language, topic, take: limit }));
  } catch (error) { return next(error); }
};

exports.getGenerated = async (req, res, next) => {
  try {
    const item = await posts.findPost(req.params.id);
    return item && item.status !== "deleted" ? res.json(item) : res.status(404).json({ message: "Generated post not found" });
  } catch (error) { return next(error); }
};

exports.publish = async (req, res) => {
  try { return res.json(await posts.publishPost(req.params.id)); } catch (error) { return fail(res, error); }
};

exports.updateGenerated = async (req, res) => {
  try { return res.json(await posts.updatePost(req.params.id, req.body || {})); } catch (error) { return fail(res, error); }
};

exports.deleteGenerated = async (req, res) => {
  try {
    await posts.deletePost(req.params.id);
    return res.json({ ok: true });
  } catch (error) { return fail(res, error); }
};

exports.regenerate = async (req, res) => {
  try { return res.status(202).json(await posts.regeneratePost(req.params.id, req.body || {})); } catch (error) { return fail(res, error); }
};

exports.setPaused = async (req, res, next) => {
  try {
    const paused = Boolean(req.body?.paused);
    await prisma.aIAutoPostConfig.upsert({
      where: { singletonKey: "default" },
      create: { singletonKey: "default", paused },
      update: { paused },
    });
    return res.json({ paused });
  } catch (error) { return next(error); }
};
