const fs = require("fs");
const path = require("path");
const { prisma } = require("./db");

const CACHE_TTL_MS = 15000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
// Models Google has retired for new API keys; saved settings using them
// are moved to the current default.
const RETIRED_GEMINI_MODELS = new Set([
  "gemini-1.5-flash",
  "gemini-1.5-pro",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
]);
let cache = { at: 0, doc: null };

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-6";
const PROVIDERS = ["gemini", "claude", "openai", "cursor", "grok", "groq", "ollama"];

// Which provider answers for the features that work without the user picking
// one. "default" follows the default provider. Recovery holds sensitive health
// text, so it uses exactly the provider chosen here and never another one.
const TEXT_PROVIDERS = ["claude", "gemini", "openai", "groq", "grok"];
const FEATURES = {
  captions: { fallback: "default", choices: TEXT_PROVIDERS },
  categories: { fallback: "gemini", choices: TEXT_PROVIDERS },
  fitness: { fallback: "gemini", choices: TEXT_PROVIDERS },
  recovery: { fallback: "gemini", choices: ["claude", "gemini"] },
  chat: { fallback: "openai", choices: TEXT_PROVIDERS },
};

const normalizeFeatures = (input) =>
  Object.fromEntries(
    Object.entries(FEATURES).map(([name, { fallback, choices }]) => {
      const wanted = input?.[name];
      const allowed = choices.includes(wanted) || (wanted === "default" && name !== "recovery");
      return [name, allowed ? wanted : fallback];
    }),
  );

const defaultDoc = () => ({
  singletonKey: "default",
  defaultProvider: "gemini",
  enabled: {
    gemini: true,
    claude: true,
    openai: true,
    cursor: true,
    grok: true,
    groq: true,
    ollama: true,
  },
  models: {
    gemini: GEMINI_MODEL,
    claude: CLAUDE_MODEL,
    openai: "gpt-4o-mini",
    cursor: "composer-2.5",
    grok: "grok-3-mini",
    groq: "openai/gpt-oss-20b",
    ollama: "qwen3:4b",
  },
  keys: { gemini: "", claude: "", openai: "", cursor: "", grok: "", groq: "", ollama: "" },
  cursorRepoUrl: "",
});

const stripEnvValue = (value = "") => {
  let text = String(value || "").trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
};

const readEnvFileKey = (name) => {
  try {
    const envPath = path.join(__dirname, "..", ".env");
    const text = fs.readFileSync(envPath, "utf8");
    let found = "";
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = trimmed.match(new RegExp(`^${name}\\s*=\\s*(.*)$`));
      if (!match) continue;
      const value = stripEnvValue(match[1]);
      if (value) found = value;
    }
    return found;
  } catch (_) {
    return "";
  }
};

const envFallbackFor = (provider) => {
  if (provider === "cursor") {
    return (
      stripEnvValue(process.env.CURSOR_API_KEY) ||
      readEnvFileKey("CURSOR_API_KEY")
    );
  }
  if (provider === "openai") {
    return stripEnvValue(process.env.OPENAI_API_KEY);
  }
  if (provider === "claude") {
    return (
      stripEnvValue(process.env.ANTHROPIC_API_KEY) ||
      stripEnvValue(process.env.CLAUDE_API_KEY)
    );
  }
  if (provider === "grok") {
    return stripEnvValue(process.env.XAI_API_KEY);
  }
  if (provider === "groq") {
    return stripEnvValue(process.env.GROQ_API_KEY);
  }
  if (provider === "ollama") {
    // Ollama is local by default and does not require an API key.
    return "ollama-local";
  }
  return (
    stripEnvValue(process.env.GEMINI_API_KEY) ||
    stripEnvValue(process.env.REACT_APP_GEMINI_API_KEY)
  );
};

const normalizeDoc = (doc = {}) => {
  const base = defaultDoc();
  // The feature choices are saved inside `models`: the live database is not
  // migrated, so there is no column for them.
  const { features, ...savedModels } = doc.models || {};
  const configuredModels = { ...base.models, ...savedModels };
  if (!configuredModels.claude) configuredModels.claude = base.models.claude;
  if (
    !configuredModels.gemini ||
    RETIRED_GEMINI_MODELS.has(configuredModels.gemini)
  ) {
    configuredModels.gemini = GEMINI_MODEL;
  }
  if (!doc.models?.ollama || doc.models.ollama === "llama3.2") {
    configuredModels.ollama = base.models.ollama;
  }
  return {
    ...base,
    ...doc,
    enabled: { ...base.enabled, ...(doc.enabled || {}) },
    models: configuredModels,
    features: normalizeFeatures(doc.features || features),
    keys: { ...base.keys, ...(doc.keys || {}) },
    defaultProvider:
      doc.defaultProvider === "ollama"
        ? "gemini"
        : PROVIDERS.includes(doc.defaultProvider)
          ? doc.defaultProvider
          : "gemini",
    cursorRepoUrl: String(doc.cursorRepoUrl || "").trim(),
  };
};

exports.invalidateAiSettingsCache = () => {
  cache = { at: 0, doc: null };
};

exports.loadAiSettings = async ({ force = false } = {}) => {
  if (!force && cache.doc && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.doc;
  }
  const raw = await prisma.aiSettings.upsert({
    where: { singletonKey: "default" },
    create: defaultDoc(),
    update: {},
  });
  const doc = normalizeDoc(raw);
  cache = { at: Date.now(), doc };
  return doc;
};

exports.getProviderKey = async (provider) => {
  if (!PROVIDERS.includes(provider)) return "";
  const doc = await exports.loadAiSettings();
  // Environment keys are the deployment source of truth. This also prevents
  // an obsolete key saved in the admin settings document from overriding .env.
  const envKey = envFallbackFor(provider);
  const dbKey = stripEnvValue(doc.keys?.[provider]);
  return envKey || dbKey;
};

exports.getCursorRepoUrl = async () => {
  const doc = await exports.loadAiSettings();
  return (
    String(doc.cursorRepoUrl || "").trim() ||
    stripEnvValue(process.env.CURSOR_REPO_URL)
  );
};

exports.isProviderEnabled = async (provider) => {
  const doc = await exports.loadAiSettings();
  return doc.enabled?.[provider] !== false;
};

/** The provider an app feature should use ("fitness", "captions", ...). */
exports.providerForFeature = async (feature) => {
  const doc = await exports.loadAiSettings();
  const choice = doc.features?.[feature] || FEATURES[feature]?.fallback || "default";
  return choice === "default" ? doc.defaultProvider : choice;
};

exports.publicAiStatus = async () => {
  const doc = await exports.loadAiSettings();
  const configured = {};
  for (const provider of PROVIDERS) {
    configured[provider] = Boolean(await exports.getProviderKey(provider));
  }
  return {
    defaultProvider: doc.defaultProvider,
    enabled: doc.enabled,
    models: doc.models,
    configured,
  };
};

exports.toAdminPayload = async () => {
  const doc = await exports.loadAiSettings({ force: true });
  const configured = {};
  for (const provider of PROVIDERS) {
    configured[provider] = Boolean(await exports.getProviderKey(provider));
  }
  return {
    defaultProvider: doc.defaultProvider,
    enabled: doc.enabled,
    models: doc.models,
    features: doc.features,
    cursorRepoUrl: doc.cursorRepoUrl,
    configured,
    updatedAt: doc.updatedAt || null,
  };
};

exports.updateAiSettings = async (patch = {}) => {
  const current = await exports.loadAiSettings({ force: true });
  const next = normalizeDoc(current);

  if (PROVIDERS.includes(patch.defaultProvider)) {
    next.defaultProvider = patch.defaultProvider;
  }
  if (patch.enabled && typeof patch.enabled === "object") {
    for (const provider of PROVIDERS) {
      if (typeof patch.enabled[provider] === "boolean") {
        next.enabled[provider] = patch.enabled[provider];
      }
    }
  }
  if (patch.models && typeof patch.models === "object") {
    for (const provider of PROVIDERS) {
      if (typeof patch.models[provider] === "string") {
        next.models[provider] = patch.models[provider].trim();
      }
    }
  }
  if (patch.features && typeof patch.features === "object") {
    next.features = normalizeFeatures({ ...next.features, ...patch.features });
  }
  if (typeof patch.cursorRepoUrl === "string") {
    next.cursorRepoUrl = patch.cursorRepoUrl.trim();
  }
  if (patch.keys && typeof patch.keys === "object") {
    for (const provider of PROVIDERS) {
      if (typeof patch.keys[provider] !== "string") continue;
      const value = stripEnvValue(patch.keys[provider]);
      if (!value) continue;
      next.keys[provider] = value;
    }
  }
  if (Array.isArray(patch.clearKeys)) {
    for (const provider of patch.clearKeys) {
      if (PROVIDERS.includes(provider)) next.keys[provider] = "";
    }
  }

  const data = {
    defaultProvider: next.defaultProvider,
    enabled: next.enabled,
    models: { ...next.models, features: next.features },
    keys: next.keys,
    cursorRepoUrl: next.cursorRepoUrl,
  };
  const saved = await prisma.aiSettings.upsert({
    where: { singletonKey: "default" },
    create: { singletonKey: "default", ...data },
    update: data,
  });

  const doc = normalizeDoc(saved);
  cache = { at: Date.now(), doc };
  return doc;
};

exports.PROVIDERS = PROVIDERS;
exports.FEATURES = FEATURES;
// Was the AiSettings model static; kept for any importer.
exports.AI_SETTING_PROVIDERS = PROVIDERS;
