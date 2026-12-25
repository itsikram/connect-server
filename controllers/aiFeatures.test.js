// The provider an app feature uses, and Claude in every place that uses AI.
// Settings and database are stand-ins; Claude's SDK talks to a local server.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const axios = require("axios");
const { startFakeClaude, message, streamed, sse } = require("../test/fakeClaude");

process.env.AI_CALL_LOGGING = "false";

const stub = (file, exports) => {
  const filename = path.join(__dirname, "..", file);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const settings = {
  defaultProvider: "claude",
  enabled: {},
  models: { claude: "claude-opus-5-6", gemini: "gemini-3.8-flash", groq: "openai/gpt-oss-20b" },
  keys: { claude: "c1", gemini: "g1", groq: "q1" },
  features: {},
};
stub("utils/aiSettingsStore.js", {
  PROVIDERS: ["gemini", "claude", "openai", "cursor", "grok", "groq", "ollama"],
  FEATURES: { fitness: { choices: ["claude", "gemini"] } },
  loadAiSettings: async () => settings,
  getProviderKey: async (provider) => settings.keys[provider] || "",
  isProviderEnabled: async (provider) => settings.enabled[provider] !== false,
  providerForFeature: async (feature) => settings.features[feature] || settings.defaultProvider,
  publicAiStatus: async () => ({
    ...settings,
    configured: Object.fromEntries(Object.entries(settings.keys).map(([name, key]) => [name, Boolean(key)])),
  }),
});
const profile = {
  id: "f1", user: "u1", goal: "lose", pace: "steady", age: 30, sex: "male", activityLevel: "light",
  weightKg: 80, heightCm: 175, targetCalories: 2000, macros: { proteinG: 120, carbsG: 200, fatG: 60 },
};
stub("utils/db.js", {
  newId: () => "n1",
  isValidId: () => true,
  jsonArray: (value) => (Array.isArray(value) ? value : []),
  jsonObject: (value) => (value && typeof value === "object" ? value : {}),
  prisma: new Proxy({}, {
    get: (_, model) => ({
      findUnique: async () => (model === "fitnessProfile" ? profile : null),
      findFirst: async () => (model === "fitnessProfile" ? profile : null),
      findMany: async () => [],
      aggregate: async () => ({ _sum: {}, _count: { _all: 0 } }),
      create: async ({ data }) => data,
    }),
  }),
});
stub("utils/pushNotifications.js", { sendPushToProfile: async () => {} });

let fake;
let ai;
test.before(async () => {
  fake = await startFakeClaude();
  ai = require("./aiCompleteController");
});
test.after(() => fake.close());

const outside = [];
const realPost = axios.post;
test.beforeEach(() => {
  outside.length = 0;
  Object.assign(settings, { defaultProvider: "claude", enabled: {}, features: {}, keys: { claude: "c1", gemini: "g1", groq: "q1" } });
  axios.post = async (url, body) => {
    outside.push({ url, body });
    const text = '{"a":1}';
    return url.includes("generativelanguage")
      ? { status: 200, data: { candidates: [{ content: { parts: [{ text }] } }] } }
      : { status: 200, data: { choices: [{ message: { content: text } }] } };
  };
});
test.afterEach(() => {
  axios.post = realPost;
});

const response = () => {
  const res = new EventEmitter();
  return Object.assign(res, {
    statusCode: 200,
    events: [],
    headersSent: false,
    writableEnded: false,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; res.writableEnded = true; return res; },
    setHeader() {},
    flushHeaders() { res.headersSent = true; },
    write(chunk) { res.events.push(JSON.parse(String(chunk).slice(6))); },
    end() { res.writableEnded = true; },
  });
};
const chat = (body) => ({ body: { provider: "claude", model: "claude-opus-5-6", messages: [{ role: "user", content: "Open home" }], ...body }, profile: { _id: "u1" } });

test("the AI agent answers with Claude", async () => {
  fake.answer(message('{"type":"response","message":"Hi"}'));
  const res = response();
  await ai.completeAiChat(chat({ json: true, useTools: false }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { text: '{"type":"response","message":"Hi"}', provider: "claude", model: "claude-opus-5-6" });
  assert.equal(fake.calls[0].body.tools, undefined);
});

test("older apps get Claude's app actions as the plan they know, streaming or not", async () => {
  const call = { name: "navigate", input: { route: "Home" } };
  fake.answer(message([{ type: "tool_use", id: "t1", ...call }], { stop_reason: "tool_use" }));
  const res = response();
  await ai.completeAiChat(chat(), res);
  const plan = JSON.parse(res.body.text);
  assert.deepEqual([plan.type, plan.actions[0].action, plan.actions[0].parameters], ["action", "NAVIGATE", { route: "Home" }]);
  const tool = fake.calls[0].body.tools.find(({ name }) => name === "navigate");
  assert.equal(tool.input_schema.type, "object");

  fake.answer((request, reply) => sse(reply, streamed(call)));
  const live = response();
  await ai.streamAiChat(chat(), live);
  const last = live.events[live.events.length - 1];
  assert.equal(last.done, true);
  assert.equal(JSON.parse(last.text).actions[0].action, "NAVIGATE");
});

test("Claude's answer is shown while it is written", async () => {
  fake.answer((request, reply) => sse(reply, streamed(["Good ", "morning"])));
  const res = response();
  await ai.streamAiChat(chat({ useTools: false }), res);
  assert.deepEqual(res.events.map(({ text }) => text), ["Good ", "Good morning", "Good morning"]);
  assert.equal(res.events[2].provider, "claude");
});

test("another provider helps out when Claude is down, but not after a refusal", async () => {
  fake.answer((request, reply) => {
    reply.writeHead(401, { "content-type": "application/json" });
    reply.end('{"type":"error","error":{"type":"authentication_error","message":"invalid key"}}');
  });
  const res = response();
  await ai.completeAiChat(chat({ useTools: false }), res);
  assert.equal(res.body.provider, "groq");

  settings.keys.claude = "c2";
  fake.answer(message([], { stop_reason: "refusal" }));
  outside.length = 0;
  await assert.rejects(ai.completeForFeature({ feature: "captions", provider: "claude", messages: [{ role: "user", content: "x" }] }), (error) => error.refusal);
  assert.equal(outside.length, 0);
});

const schema = { type: "object", properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false };
test("a feature uses its own provider and gets JSON from each of them", async () => {
  fake.answer(message('{"a":1}'));
  const request = { feature: "fitness", messages: [{ role: "user", content: "x" }], schema, fallback: false };
  for (const provider of ["claude", "gemini", "groq"]) {
    settings.features.fitness = provider;
    const answer = await ai.completeForFeature(request);
    assert.equal(answer.provider, provider);
    assert.deepEqual(JSON.parse(answer.text), { a: 1 });
  }
  assert.equal(fake.calls[0].body.output_config.format.type, "json_schema");
  const [gemini, groq] = outside;
  assert.deepEqual(gemini.body.generationConfig.responseSchema, { type: "OBJECT", properties: { a: { type: "NUMBER" } }, required: ["a"] });
  assert.match(groq.body.messages[0].content, /JSON schema/);
  assert.deepEqual(groq.body.response_format, { type: "json_object" });
});

test("without fallback, no other provider ever sees the request", async () => {
  settings.features.fitness = "claude";
  settings.keys.claude = "";
  await assert.rejects(ai.completeForFeature({ feature: "fitness", messages: [{ role: "user", content: "x" }], fallback: false }), { code: "AI_NOT_CONFIGURED" });
  assert.equal(outside.length, 0);
});

test("food photos and the fitness coach work with Claude", async () => {
  const fitness = require("./fitnessController");
  fake.answer(message('{"name":"Rice and dal","serving":"1 plate","calories":520,"proteinG":18,"carbsG":88,"fatG":9,"fiberG":8}'));
  const res = response();
  const file = { mimetype: "image/jpeg", buffer: Buffer.from("not really a photo") };
  await fitness.analyzeMeal({ body: { mealType: "lunch" }, file, profile: { _id: "u1" } }, res);
  assert.equal(res.body.analysis.calories, 520);
  assert.equal(res.body.provider, "gemini", "the apps know this value as 'by AI'");
  assert.equal(fake.calls[0].body.messages[0].content[1].source.type, "base64");

  fake.answer(message("Drink water."));
  const advice = response();
  await fitness.coach({ body: { question: "What next?", history: [{ role: "user", text: "Hi" }, { role: "coach", text: "Hello" }] }, profile: { _id: "u1" } }, advice);
  assert.equal(advice.body.reply, "Drink water.");
  assert.deepEqual(fake.calls[0].body.messages.map(({ role }) => role), ["user", "assistant", "user"]);
  assert.equal(outside.length, 0);
});

test("fitness still answers when no AI is set up", async () => {
  settings.keys = {};
  const fitness = require("./fitnessController");
  const res = response();
  await fitness.analyzeMeal({ body: { name: "Rice" }, profile: { _id: "u1" } }, res);
  assert.equal(res.body.provider, "placeholder");
});

test("posts are sorted with Claude, else with the feed's own words", async () => {
  const { categorizeContent } = require("../services/aiCategorizationService");
  fake.answer(message('{"categories":["Food"],"sentiment":"positive","contentSafetyFlags":[]}'));
  const result = await categorizeContent({ content: { caption: "Best biryani in Dhaka" }, kind: "post" });
  assert.deepEqual([result.provider, result.categories, result.sentiment], ["claude", ["food"], "positive"]);
  settings.keys = {};
  assert.equal((await categorizeContent({ content: { caption: "Best biryani" }, kind: "post" })).provider, "fallback");
});

test("recovery uses only the provider chosen for it", async () => {
  const { createRecoveryAi } = require("../services/recoveryAi");
  const recovery = createRecoveryAi();
  settings.features.recovery = "claude";
  fake.answer(message(JSON.stringify({ reply: "One breath at a time.", risk: "none", riskType: "none", suggestedTool: "breathing" })));
  const good = await recovery.coachReply({ message: "It is hard today" });
  assert.equal(good.reply, "One breath at a time.");
  const { format } = fake.calls[0].body.output_config;
  assert.equal(format.schema.type, "object");
  assert.equal(format.schema.additionalProperties, false);

  fake.answer(message([], { stop_reason: "refusal" }));
  const refused = await recovery.coachReply({ message: "x" });
  assert.equal(refused.source, "fallback");
  assert.equal(outside.length, 0, "never sent to another provider");
});

test("the admin can test a Claude key, and a refused key does not sign the admin out", async () => {
  const admin = require("./aiSettingsController");
  fake.answer(message("OK"));
  const res = response();
  await admin.testAdminAiProvider({ body: { provider: "claude" }, admin: {} }, res);
  assert.deepEqual([res.statusCode, res.body.ok, res.body.reply], [200, true, "OK"]);

  fake.answer((request, reply) => {
    reply.writeHead(401, { "content-type": "application/json" });
    reply.end('{"type":"error","error":{"type":"authentication_error","message":"invalid key"}}');
  });
  const refused = response();
  await admin.testAdminAiProvider({ body: { provider: "claude", apiKey: "wrong" }, admin: {} }, refused);
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body.message, /invalid key/);
});
