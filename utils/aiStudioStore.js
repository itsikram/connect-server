// Admin → AI Content Studio: settings (API keys, models, form defaults) and the
// content library table. Keys are saved in the shared database so every live
// server picks them up; env variables still work as fallbacks.
const { prisma, jsonArray, jsonObject } = require("./db");
const { getProviderKey, loadAiSettings } = require("./aiSettingsStore");

const CACHE_TTL_MS = 15000;
const DEFAULT_CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const DEFAULT_GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image";
const PROVIDERS = ["claude", "gemini", "heygen"];
const KEY_COLUMNS = { claude: "anthropicKey", gemini: "geminiKey", heygen: "heygenKey" };

let cache = { at: 0, doc: null };
let tablesReady = null;

const charset = "DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci";

// Live databases are not migrated automatically; create the tables on first use.
// Matches what `prisma db push` generates for AIStudioSettings / AIStudioItem.
const ensureTables = () => {
  if (!tablesReady) {
    tablesReady = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`aistudiosettings\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`singletonKey\` VARCHAR(32) NOT NULL DEFAULT 'default',
        \`anthropicKey\` TEXT NULL,
        \`geminiKey\` TEXT NULL,
        \`heygenKey\` TEXT NULL,
        \`claudeModel\` VARCHAR(128) NOT NULL DEFAULT '',
        \`geminiTextModel\` VARCHAR(128) NOT NULL DEFAULT '',
        \`geminiImageModel\` VARCHAR(128) NOT NULL DEFAULT '',
        \`defaults\` JSON NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL,
        UNIQUE INDEX \`aistudiosettings_singletonKey_key\`(\`singletonKey\`),
        PRIMARY KEY (\`id\`)
      ) ${charset}`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`aistudioitems\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`kind\` VARCHAR(16) NOT NULL,
        \`status\` VARCHAR(16) NOT NULL DEFAULT 'generating',
        \`stage\` VARCHAR(64) NULL,
        \`prompt\` TEXT NULL,
        \`title\` VARCHAR(191) NULL,
        \`caption\` TEXT NULL,
        \`hashtags\` JSON NULL,
        \`script\` TEXT NULL,
        \`imagePrompt\` TEXT NULL,
        \`images\` JSON NULL,
        \`videoUrl\` TEXT NULL,
        \`thumbnailUrl\` TEXT NULL,
        \`providerJobId\` VARCHAR(128) NULL,
        \`writer\` VARCHAR(32) NULL,
        \`writerModel\` VARCHAR(128) NULL,
        \`imageModel\` VARCHAR(128) NULL,
        \`options\` JSON NULL,
        \`author\` VARCHAR(32) NULL,
        \`autoPublish\` BOOLEAN NOT NULL DEFAULT false,
        \`publishedType\` VARCHAR(16) NULL,
        \`publishedId\` VARCHAR(32) NULL,
        \`error\` TEXT NULL,
        \`createdBy\` VARCHAR(32) NULL,
        \`checkedAt\` DATETIME(3) NULL,
        \`publishedAt\` DATETIME(3) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL,
        INDEX \`aistudioitems_status_idx\`(\`status\`),
        INDEX \`aistudioitems_createdAt_idx\`(\`createdAt\`),
        PRIMARY KEY (\`id\`)
      ) ${charset}`);
    })().catch((error) => {
      tablesReady = null;
      throw error;
    });
  }
  return tablesReady;
};

const clean = (value) => {
  let text = String(value || "").trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text;
};

const envKeyFor = (provider) => {
  if (provider === "claude") return clean(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY);
  if (provider === "gemini") return clean(process.env.GEMINI_API_KEY || process.env.REACT_APP_GEMINI_API_KEY);
  if (provider === "heygen") return clean(process.env.HEYGEN_API_KEY);
  return "";
};

const DEFAULTS = {
  writer: "auto",
  language: "English",
  tone: "engaging",
  imageStyle: "cinematic photo",
  aspectRatio: "4:5",
  videoAspectRatio: "9:16",
  avatarId: "",
  voiceId: "",
  authorProfile: "",
};

const normalizeDefaults = (value) => {
  const input = jsonObject(value);
  const out = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (typeof input[key] === "string") out[key] = input[key].trim().slice(0, 191);
  }
  return out;
};

const loadStudioSettings = async ({ fresh = false } = {}) => {
  if (!fresh && cache.doc && Date.now() - cache.at < CACHE_TTL_MS) return cache.doc;
  await ensureTables();
  const row = await prisma.aIStudioSettings.upsert({
    where: { singletonKey: "default" },
    update: {},
    create: { singletonKey: "default" },
  });
  const doc = {
    keys: { claude: clean(row.anthropicKey), gemini: clean(row.geminiKey), heygen: clean(row.heygenKey) },
    models: {
      claude: clean(row.claudeModel),
      geminiText: clean(row.geminiTextModel),
      geminiImage: clean(row.geminiImageModel),
    },
    defaults: normalizeDefaults(row.defaults),
    postStyle: jsonObject(jsonObject(row.defaults).postStyle),
    freeContent: jsonObject(jsonObject(row.defaults).freeContent),
    updatedAt: row.updatedAt,
  };
  cache = { at: Date.now(), doc };
  return doc;
};

/** The key a provider uses: the one saved in the studio first, then env / AI settings. */
const getStudioKey = async (provider) => {
  const doc = await loadStudioSettings();
  const saved = doc.keys[provider];
  if (saved) return saved;
  // Claude and Gemini keys are shared with every AI feature (Settings → AI)
  if (provider === "claude" || provider === "gemini") return clean(await getProviderKey(provider));
  return envKeyFor(provider);
};

const resolveModels = async () => {
  const doc = await loadStudioSettings();
  const ai = await loadAiSettings().catch(() => null);
  const geminiText =
    doc.models.geminiText || ai?.models?.gemini || process.env.GEMINI_MODEL || "gemini-flash-latest";
  // A key of its own keeps the studio's own model; the shared key brings the
  // model chosen in Settings → AI.
  const ownClaudeKey = doc.keys.claude || envKeyFor("claude");
  return {
    claude: doc.models.claude || (!ownClaudeKey && ai?.models?.claude) || DEFAULT_CLAUDE_MODEL,
    geminiText,
    geminiImage: doc.models.geminiImage || DEFAULT_GEMINI_IMAGE_MODEL,
  };
};

/**
 * How scheduled AI posts look (Admin → AI Posts). Kept inside the studio's
 * defaults because live databases get no new columns by themselves.
 */
const loadPostStyle = async () => (await loadStudioSettings()).postStyle;
// One save at a time: each reads the whole column and writes it back
let saving = Promise.resolve();
const saveDefaults = (change) => {
  const next = saving.then(async () => {
    const { defaults, postStyle, freeContent } = await loadStudioSettings({ fresh: true });
    await prisma.aIStudioSettings.update({
      where: { singletonKey: "default" },
      data: { defaults: { ...defaults, postStyle, freeContent, ...change({ freeContent }) } },
    });
    cache = { at: 0, doc: null };
  });
  saving = next.catch(() => {});
  return next;
};
const savePostStyle = (postStyle) => saveDefaults(() => ({ postStyle }));

/** Free content (Pexels, Pixabay, NASA): keys, posting times. Holds keys, so never send it to a browser. */
const loadFreeContent = async (options) => (await loadStudioSettings(options)).freeContent;
const saveFreeContent = (patch) => saveDefaults(({ freeContent }) => ({ freeContent: { ...freeContent, ...patch } }));

const keyHint = (key) => (key ? `…${key.slice(-4)}` : "");

/** Safe payload for the admin panel: never includes a key, only whether one is set. */
const toAdminSettings = async () => {
  const doc = await loadStudioSettings({ fresh: true });
  const configured = {};
  const hints = {};
  const sources = {};
  for (const provider of PROVIDERS) {
    const key = await getStudioKey(provider);
    configured[provider] = Boolean(key);
    hints[provider] = keyHint(key);
    sources[provider] = doc.keys[provider] ? "studio" : !key ? "" : envKeyFor(provider) ? "env" : "ai-settings";
  }
  return {
    configured,
    keyHints: hints,
    keySources: sources,
    models: doc.models,
    effectiveModels: await resolveModels(),
    defaults: doc.defaults,
    updatedAt: doc.updatedAt,
  };
};

const saveStudioSettings = async (patch = {}) => {
  await ensureTables();
  const data = {};
  if (patch.keys && typeof patch.keys === "object") {
    for (const provider of PROVIDERS) {
      const value = clean(patch.keys[provider]);
      if (value) data[KEY_COLUMNS[provider]] = value.slice(0, 4000);
    }
  }
  if (Array.isArray(patch.clearKeys)) {
    for (const provider of patch.clearKeys) {
      if (KEY_COLUMNS[provider]) data[KEY_COLUMNS[provider]] = null;
    }
  }
  if (patch.models && typeof patch.models === "object") {
    const map = { claude: "claudeModel", geminiText: "geminiTextModel", geminiImage: "geminiImageModel" };
    for (const [field, column] of Object.entries(map)) {
      if (typeof patch.models[field] === "string") {
        data[column] = patch.models[field].trim().replace(/[^\w.:/-]/g, "").slice(0, 128);
      }
    }
  }
  if (patch.defaults && typeof patch.defaults === "object") {
    const { postStyle, freeContent } = await loadStudioSettings({ fresh: true });
    data.defaults = { ...normalizeDefaults(patch.defaults), postStyle, freeContent };
  }
  await prisma.aIStudioSettings.upsert({
    where: { singletonKey: "default" },
    update: data,
    create: { singletonKey: "default", ...data },
  });
  cache = { at: 0, doc: null };
  return toAdminSettings();
};

/** Item row → API shape (Json columns as arrays / objects). */
const shapeItem = (row) =>
  row && {
    ...row,
    hashtags: jsonArray(row.hashtags),
    images: jsonArray(row.images),
    options: jsonObject(row.options),
  };

module.exports = {
  ensureTables,
  loadFreeContent,
  loadPostStyle,
  loadStudioSettings,
  saveFreeContent,
  savePostStyle,
  saveStudioSettings,
  toAdminSettings,
  getStudioKey,
  resolveModels,
  shapeItem,
  STUDIO_PROVIDERS: PROVIDERS,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_GEMINI_IMAGE_MODEL,
};
