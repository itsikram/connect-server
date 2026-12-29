// Admin → AI Content Studio (routes in Routes/adminRoutes.js, admin role required).
const studio = require("../services/aiStudioService");
const freeContent = require("../services/freeContent");
const { toAdminSettings, saveStudioSettings, getStudioKey, resolveModels } = require("../utils/aiStudioStore");
const { brainstormIdeas } = require("../services/aiStudio/writer");
const { completeClaude, listClaudeModels } = require("../services/aiStudio/claude");
const heygen = require("../services/aiStudio/heygen");
const { listPacks } = require("../services/aiStudio/contentPacks");

const send = (res, error, fallback = 500) => {
  let status = error?.status && error.status >= 400 && error.status < 600 ? error.status : fallback;
  // A refused AI key must not look like the admin's own session being refused
  if (status === 401) status = 400;
  if (status >= 500) console.error("[ai-studio]", error?.message || error);
  return res.status(status).json({ message: String(error?.message || "AI Studio request failed").slice(0, 400) });
};

const notFound = (res) => res.status(404).json({ message: "Content not found" });

/** Every studio request tells background jobs this server's public address (for media links). */
exports.rememberBase = (req, res, next) => {
  studio.rememberBase(req);
  next();
};

exports.getSettings = async (req, res) => {
  try {
    return res.json(await toAdminSettings());
  } catch (error) {
    return send(res, error);
  }
};

exports.updateSettings = async (req, res) => {
  try {
    return res.json(await saveStudioSettings(req.body || {}));
  } catch (error) {
    return send(res, error);
  }
};

/** Checks a provider key: the one typed in the form, else the saved one. */
exports.testProvider = async (req, res) => {
  const provider = String(req.body?.provider || "");
  try {
    const typed = String(req.body?.apiKey || "").trim();
    const apiKey = typed || (await getStudioKey(provider));
    if (!apiKey) return res.status(400).json({ message: `No ${provider} key is set` });
    const models = await resolveModels();
    if (provider === "claude") {
      const result = await completeClaude({ apiKey, model: models.claude, prompt: "Reply with the single word OK.", effort: "low" });
      return res.json({ ok: true, provider, model: result.model, reply: result.text.slice(0, 60) });
    }
    if (provider === "gemini") {
      const { completeGemini } = require("./aiCompleteController");
      const reply = await completeGemini({
        apiKey,
        model: models.geminiText,
        system: "Reply with the single word OK.",
        messages: [{ role: "user", content: "ping" }],
        json: false,
        temperature: 0,
        maxTokens: 16,
      });
      return res.json({ ok: true, provider, model: models.geminiText, reply: String(reply).slice(0, 60) });
    }
    if (provider === "heygen") {
      await heygen.pingHeygen(apiKey);
      return res.json({ ok: true, provider, reply: "Key accepted" });
    }
    return res.status(400).json({ message: "Unknown provider" });
  } catch (error) {
    return send(res, error, 502);
  }
};

exports.listClaudeModels = async (req, res) => {
  try {
    const apiKey = await getStudioKey("claude");
    if (!apiKey) return res.json({ models: [] });
    return res.json({ models: await listClaudeModels(apiKey) });
  } catch (error) {
    return send(res, error, 502);
  }
};

exports.listAvatars = async (req, res) => {
  try {
    const apiKey = await getStudioKey("heygen");
    if (!apiKey) return res.json({ avatars: [], nextToken: null });
    return res.json(await heygen.listAvatars(apiKey, { ownership: req.query.ownership, token: req.query.token }));
  } catch (error) {
    return send(res, error, 502);
  }
};

exports.listVoices = async (req, res) => {
  try {
    const apiKey = await getStudioKey("heygen");
    if (!apiKey) return res.json({ voices: [], nextToken: null });
    return res.json(
      await heygen.listVoices(apiKey, {
        type: req.query.type,
        language: req.query.language,
        query: req.query.q,
        token: req.query.token,
      }),
    );
  } catch (error) {
    return send(res, error, 502);
  }
};

/** Videos in the HeyGen account (made in the web app with plan credits, or by the API). */
exports.listHeygenVideos = async (req, res) => {
  try {
    const apiKey = await getStudioKey("heygen");
    if (!apiKey) return res.json({ videos: [], nextToken: null });
    return res.json(await heygen.listVideos(apiKey, { token: req.query.token, title: req.query.q }));
  } catch (error) {
    return send(res, error, 502);
  }
};

/** New library item from a finished HeyGen video (or a direct video link). */
exports.importVideo = async (req, res) => {
  try {
    return res.status(202).json(await studio.importVideo({ input: req.body || {}, adminId: req.admin?._id }));
  } catch (error) {
    return send(res, error);
  }
};

/** Attaches the HeyGen-app render to a script item. */
exports.attach = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id, { refresh: false });
    if (!item) return notFound(res);
    return res.status(202).json(await studio.attachVideo(item, { link: req.body?.link, useCaptioned: req.body?.useCaptioned }));
  } catch (error) {
    return send(res, error);
  }
};

exports.listPacks = async (req, res) => {
  try {
    const { prisma } = require("../utils/db");
    const { ensureTables } = require("../utils/aiStudioStore");
    await ensureTables();
    const packs = listPacks();
    const used = await Promise.all(packs.map((pack) => prisma.aIStudioItem.count({ where: { createdBy: `pack:${pack.id}` } })));
    return res.json({ packs: packs.map((pack, index) => ({ ...pack, generated: used[index] })) });
  } catch (error) {
    return send(res, error);
  }
};

exports.runPack = async (req, res) => {
  try {
    const items = await studio.createPack({
      packId: req.params.id,
      adminId: req.admin?._id,
      overrides: { writer: req.body?.writer, language: req.body?.language, authorProfile: req.body?.authorProfile },
    });
    return res.status(202).json({ items });
  } catch (error) {
    return send(res, error);
  }
};

exports.ideas = async (req, res) => {
  try {
    const result = await brainstormIdeas({
      writer: req.body?.writer,
      niche: req.body?.niche,
      language: String(req.body?.language || "English").slice(0, 40),
      count: req.body?.count,
    });
    return res.json({ ideas: result.data, writer: result.writer, model: result.model });
  } catch (error) {
    return send(res, error, 502);
  }
};

exports.create = async (req, res) => {
  try {
    const item = await studio.createItem({ input: req.body || {}, adminId: req.admin?._id });
    return res.status(202).json(item);
  } catch (error) {
    return send(res, error);
  }
};

exports.list = async (req, res) => {
  try {
    return res.json(await studio.listItems({ status: req.query.status, kind: req.query.kind, take: req.query.limit }));
  } catch (error) {
    return send(res, error);
  }
};

exports.get = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id);
    return item ? res.json(item) : notFound(res);
  } catch (error) {
    return send(res, error);
  }
};

exports.update = async (req, res) => {
  try {
    const item = await studio.editItem(req.params.id, req.body || {});
    return item ? res.json(item) : notFound(res);
  } catch (error) {
    return send(res, error);
  }
};

exports.publish = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id, { refresh: false });
    if (!item) return notFound(res);
    return res.json(
      await studio.publishItem(item, {
        imageIndex: req.body?.imageIndex,
        allImages: Boolean(req.body?.allImages),
        authorProfile: req.body?.authorProfile,
      }),
    );
  } catch (error) {
    return send(res, error);
  }
};

exports.unpublish = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id, { refresh: false });
    if (!item) return notFound(res);
    return res.json(await studio.unpublishItem(item));
  } catch (error) {
    return send(res, error);
  }
};

exports.regenerate = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id, { refresh: false });
    if (!item) return notFound(res);
    return res.status(202).json(await studio.regenerateItem(item, req.body || {}));
  } catch (error) {
    return send(res, error);
  }
};

exports.remove = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id, { refresh: false });
    if (!item) return notFound(res);
    return res.json(await studio.deleteItem(item));
  } catch (error) {
    return send(res, error);
  }
};

// ---- Free content: Pexels, Pixabay and NASA ----
const answer = (work) => async (req, res) => {
  try {
    return res.json(await work(req));
  } catch (error) {
    return send(res, error);
  }
};
exports.freeSettings = answer(() => freeContent.settingsForAdmin());
exports.saveFreeSettings = answer((req) => freeContent.saveSettings(req.body || {}));
exports.testFreeKey = answer((req) => freeContent.testKey(String(req.body?.source || ""), req.body?.apiKey));
exports.searchFree = answer((req) => {
  const { source, kind, q, page } = req.query;
  return freeContent.search({ source: String(source || ""), kind: String(kind || ""), q: String(q || ""), page });
});
exports.importFree = answer((req) => freeContent.importItems(req.body || {}));
exports.schedule = async (req, res) => {
  try {
    const item = await studio.getItem(req.params.id, { refresh: false });
    if (!item) return notFound(res);
    return res.json(await freeContent.setScheduled(item, req.body?.on !== false));
  } catch (error) {
    return send(res, error);
  }
};
