// AI settings: Claude next to the other providers, and the provider chosen for
// each app feature (saved without a new database column).
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "GEMINI_API_KEY", "REACT_APP_GEMINI_API_KEY", "CLAUDE_MODEL"]) delete process.env[name];

// What an older server version saved: no word about Claude.
let row = {
  defaultProvider: "groq",
  enabled: { gemini: true },
  models: { gemini: "gemini-3.8-flash", groq: "openai/gpt-oss-20b" },
  keys: { gemini: "g1" },
  cursorRepoUrl: "",
};
const dbPath = path.join(__dirname, "db.js");
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { prisma: { aiSettings: { upsert: async ({ update }) => (row = { ...row, ...JSON.parse(JSON.stringify(update)) }) } } },
};
const store = require("./aiSettingsStore");

test("settings saved before Claude existed still load", async () => {
  const doc = await store.loadAiSettings({ force: true });
  assert.equal(doc.models.claude, "claude-opus-5-6");
  assert.equal(doc.enabled.claude, true);
  assert.equal(await store.getProviderKey("claude"), "", "a Gemini key is never used for Claude");
  const status = await store.publicAiStatus();
  assert.equal(status.configured.claude, false);
  assert.equal(status.models.features, undefined);
});

test("features keep their old provider until the admin changes it", async () => {
  assert.equal(await store.providerForFeature("fitness"), "gemini");
  assert.equal(await store.providerForFeature("recovery"), "gemini");
  assert.equal(await store.providerForFeature("chat"), "openai");
  assert.equal(await store.providerForFeature("captions"), "groq", "follows the default provider");
});

test("the admin can save a Claude key, model and choices", async () => {
  await store.updateAiSettings({
    defaultProvider: "claude",
    keys: { claude: ' "sk-test" ', groq: "q1" },
    models: { claude: "claude-sonnet-5-6" },
    features: { fitness: "claude", recovery: "groq", chat: "default", captions: "nonsense" },
  });
  const doc = await store.loadAiSettings({ force: true });
  assert.equal(doc.defaultProvider, "claude");
  assert.equal(doc.keys.claude, "sk-test");
  assert.equal(doc.keys.groq, "q1");
  assert.equal(doc.models.claude, "claude-sonnet-5-6");
  assert.equal(await store.providerForFeature("fitness"), "claude");
  assert.equal(await store.providerForFeature("chat"), "claude");
  assert.equal(await store.providerForFeature("captions"), "claude");
  assert.equal(await store.providerForFeature("recovery"), "gemini", "recovery only goes to Claude or Gemini");
  const payload = await store.toAdminPayload();
  assert.equal(JSON.stringify(payload).includes("sk-test"), false);
  assert.equal(payload.features.fitness, "claude");
});

test("saving something else keeps the choices", async () => {
  await store.updateAiSettings({ enabled: { cursor: false } });
  assert.equal(await store.providerForFeature("fitness"), "claude");
  assert.equal(row.models.features.fitness, "claude");
});
