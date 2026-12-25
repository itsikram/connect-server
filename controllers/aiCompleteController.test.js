const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");
const axios = require("axios");

process.env.AI_CALL_LOGGING = "false";

// Provider settings without a database.
const settings = {
  defaultProvider: "gemini",
  enabled: {},
  models: { gemini: "gemini-3.8-flash", groq: "openai/gpt-oss-20b", openai: "gpt-4o-mini" },
  keys: { gemini: "g1" },
};
const storePath = path.join(__dirname, "..", "utils", "aiSettingsStore.js");
require.cache[storePath] = {
  id: storePath,
  filename: storePath,
  loaded: true,
  exports: {
    getProviderKey: async (provider) => settings.keys[provider] || "",
    isProviderEnabled: async (provider) => settings.enabled[provider] !== false,
    providerForFeature: async () => settings.defaultProvider,
    publicAiStatus: async () => ({
      ...settings,
      configured: Object.fromEntries(
        Object.entries(settings.keys).map(([name, key]) => [name, Boolean(key)]),
      ),
    }),
  },
};

const loadController = () => {
  // A fresh copy, so remembered keys and providers never leak between tests.
  delete require.cache[require.resolve("./aiCompleteController")];
  return require("./aiCompleteController");
};

const realPost = axios.post;
const withProvider = async (handler, run) => {
  const calls = [];
  axios.post = async (url, body, config) => {
    // Bodies are reused between retries, so keep a copy of what was sent.
    calls.push({ url, body: JSON.parse(JSON.stringify(body)), config });
    const answer = await handler({ url, body, config, count: calls.length });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  try {
    return { result: await run(), calls };
  } finally {
    axios.post = realPost;
  }
};

const gemini = (text, extra = {}) => ({
  status: 200,
  data: { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], ...extra },
});
const failure = (status, message) => ({ status, data: { error: { message } } });
const sse = (payloads, { split = 0 } = {}) => {
  const bytes = Buffer.from(
    payloads.map((item) => `data: ${typeof item === "string" ? item : JSON.stringify(item)}\n\n`).join(""),
  );
  const chunks = [];
  const size = split || bytes.length;
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
  return { status: 200, data: Readable.from(chunks) };
};
const sseFailure = (status, message) => ({
  status,
  data: Readable.from([Buffer.from(JSON.stringify({ error: { message } }))]),
});

const fakeRes = () => {
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: 200,
    events: [],
    headersSent: false,
    writableEnded: false,
    status(code) { res.statusCode = code; return res; },
    setHeader() {},
    flushHeaders() { res.headersSent = true; },
    write(chunk) { res.events.push(JSON.parse(String(chunk).replace(/^data: /, ""))); },
    end() { res.writableEnded = true; },
    json(body) { res.body = body; res.headersSent = true; return res; },
  });
  return res;
};
const ask = async (method, body) => {
  const res = fakeRes();
  await loadController()[method](
    { body: { provider: "gemini", model: "gemini-3.8-flash", useTools: false, ...body }, profile: { _id: "u1" } },
    res,
  );
  return res;
};
const user = (content) => [{ role: "user", content }];

test.beforeEach(() => {
  settings.keys = { gemini: "g1" };
  settings.enabled = {};
});

test("Bangla letters split across network chunks stay intact", async () => {
  const message = "রহিমকে কল দিচ্ছি।";
  const { result } = await withProvider(
    () => sse([{ candidates: [{ content: { parts: [{ text: message }] } }] }], { split: 5 }),
    () => ask("streamAiChat", { messages: user("রহিমকে কল দাও") }),
  );
  assert.equal(result.events.at(-1).text, message);
  assert.equal(result.events.at(-1).done, true);
});

test("a usage chunk without choices does not repeat the last words", async () => {
  settings.keys = { openai: "o1" };
  const { result } = await withProvider(
    () => sse([
      { choices: [{ delta: { content: "Hello" } }] },
      { choices: [{ delta: { content: " there" } }] },
      { choices: [], usage: { total_tokens: 9 } },
      "[DONE]",
    ]),
    () => ask("streamAiChat", { provider: "openai", model: "gpt-4o-mini", messages: user("hi") }),
  );
  assert.equal(result.events.at(-1).text, "Hello there");
  assert.deepEqual(result.events.map((event) => event.text), ["Hello", "Hello there", "Hello there"]);
});

test("pictures reach Gemini on the non-streaming endpoint too", async () => {
  const { result, calls } = await withProvider(
    () => gemini("A cat"),
    () => ask("completeAiChat", {
      messages: user([
        { type: "text", text: "What is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ]),
    }),
  );
  assert.deepEqual(calls[0].body.contents[0].parts, [
    { text: "What is this?" },
    { inlineData: { mimeType: "image/png", data: "AAAA" } },
  ]);
  assert.deepEqual(result.body, { text: "A cat", provider: "gemini", model: "gemini-3.8-flash" });
});

test("Groq answers about a picture with its model that can see, also as the stand-in", async () => {
  const picture = user([
    { type: "text", text: "Write a caption" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ]);
  const reply = () => ({ status: 200, data: { choices: [{ message: { content: "A cat" } }] } });
  settings.keys = { gemini: "g1", groq: "q1" };
  try {
    const chosen = await withProvider(reply, () =>
      ask("completeAiChat", { provider: "groq", model: "openai/gpt-oss-20b", useTools: false, messages: picture }));
    assert.equal(chosen.calls[0].body.model, "qwen/qwen3.8-27b");
    assert.equal(chosen.result.body.text, "A cat");

    const standIn = await withProvider(
      ({ url }) => (url.includes("googleapis") ? failure(402, "Your credits are depleted.") : reply()),
      () => ask("completeAiChat", { useTools: false, messages: picture }),
    );
    assert.equal(standIn.calls.at(-1).body.model, "qwen/qwen3.8-27b");
    assert.equal(standIn.result.body.provider, "groq");

    const words = await withProvider(reply, () =>
      ask("completeAiChat", { provider: "groq", model: "openai/gpt-oss-20b", useTools: false, messages: user("hi") }));
    assert.equal(words.calls[0].body.model, "openai/gpt-oss-20b");
  } finally {
    settings.keys = { gemini: "g1" };
  }
});

test("replies get enough room for JSON plans and long translations", async () => {
  const limitFor = async (body) => {
    const { calls } = await withProvider(() => gemini("{}"), () => ask("completeAiChat", { messages: user("x"), ...body }));
    return calls[0].body.generationConfig.maxOutputTokens - 512;
  };
  assert.equal(await limitFor({ json: true, maxTokens: 120 }), 700);
  assert.equal(await limitFor({ json: true, maxTokens: 900 }), 900);
  assert.equal(await limitFor({ maxTokens: 1500 }), 1500);
  assert.equal(await limitFor({ maxTokens: 999999 }), 2048);
});

test("a busy model is retried, then replaced by the fallback model", async () => {
  const once = await withProvider(
    ({ count }) => (count === 1 ? failure(503, "The model is overloaded") : gemini("ok")),
    () => ask("completeAiChat", { messages: user("x") }),
  );
  assert.equal(once.result.body.text, "ok");
  assert.equal(once.calls.length, 2);

  const twice = await withProvider(
    ({ url }) => (url.includes("gemini-flash-latest") ? gemini("ok") : failure(503, "The model is overloaded")),
    () => ask("completeAiChat", { messages: user("x") }),
  );
  assert.equal(twice.result.body.text, "ok");
  assert.equal(twice.calls.length, 3);
});

test("a dropped connection is retried once, a timeout is not", async () => {
  const dropped = await withProvider(
    ({ count }) => (count === 1 ? Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) : gemini("ok")),
    () => ask("completeAiChat", { messages: user("x") }),
  );
  assert.equal(dropped.result.body.text, "ok");

  const slow = await withProvider(
    () => Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ECONNABORTED" }),
    () => ask("completeAiChat", { messages: user("x") }),
  );
  assert.equal(slow.result.statusCode, 502);
  assert.equal(slow.calls.length, 1);
});

test("a refused thinking setting is only tried once per model", async () => {
  const controller = loadController();
  const options = { apiKey: "g1", model: "gemini-3.8-flash", messages: user("x"), maxTokens: 100 };
  const { calls } = await withProvider(
    ({ body }) =>
      body.generationConfig.thinkingConfig?.thinkingBudget === 0
        ? failure(400, "Thinking budget 0 is not supported")
        : gemini("ok"),
    async () => {
      await controller.completeGemini(options);
      await controller.completeGemini(options);
    },
  );
  assert.deepEqual(
    calls.map((call) => call.body.generationConfig.thinkingConfig),
    [{ thinkingBudget: 0 }, { thinkingLevel: "minimal" }, { thinkingLevel: "minimal" }],
  );
});

test("another provider answers when the chosen one has no credit", async () => {
  settings.keys = { gemini: "g1", groq: "q1" };
  const controller = loadController();
  const request = {
    body: { provider: "gemini", model: "gemini-3.8-flash", json: true, useTools: false, messages: user("json please") },
    profile: { _id: "u1" },
  };
  const { calls } = await withProvider(
    ({ url }) =>
      url.includes("googleapis")
        ? sseFailure(402, "Your prepayment credits are depleted.")
        : sse([{ choices: [{ delta: { content: '{"message":"ok"}' } }] }]),
    async () => {
      for (let i = 0; i < 2; i += 1) {
        const res = fakeRes();
        await controller.streamAiChat(request, res);
        assert.deepEqual(res.events.at(-1), {
          text: '{"message":"ok"}',
          provider: "groq",
          model: "openai/gpt-oss-20b",
          done: true,
        });
      }
    },
  );
  // The second reply goes straight to the provider that works.
  assert.equal(calls.filter((call) => call.url.includes("googleapis")).length, 1);
  assert.equal(calls[1].body.reasoning_effort, "low");
});

test("a Groq model over its limit hands over to the other Groq model", async () => {
  settings.keys = { groq: "q1,q2" };
  const { calls, result } = await withProvider(
    ({ body }) =>
      body.model === "openai/gpt-oss-120b"
        ? failure(429, "Rate limit reached for model")
        : { status: 200, data: { choices: [{ message: { content: "Hi" } }] } },
    () => ask("completeAiChat", { provider: "groq", model: "openai/gpt-oss-120b", messages: user("x") }),
  );
  assert.equal(result.body.text, "Hi");
  assert.deepEqual(calls.map((call) => call.body.model), [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
  ]);
});

test("no fallback to a disabled provider, or past the user's own key", async () => {
  settings.keys = { gemini: "g1", groq: "q1" };
  settings.enabled = { groq: false };
  const disabled = await withProvider(() => failure(402, "no credit"), () => ask("completeAiChat", { messages: user("x") }));
  assert.equal(disabled.calls.length, 1);
  assert.equal(disabled.result.statusCode, 402);

  settings.enabled = {};
  const ownKey = await withProvider(
    () => failure(400, "API key not valid"),
    () => ask("completeAiChat", { messages: user("x"), apiKey: "mine" }),
  );
  assert.equal(ownKey.calls.length, 1);
  assert.equal(ownKey.result.body.message, "API key not valid");
});

test("half of a JSON plan followed by an error is reported as an error", async () => {
  const { result } = await withProvider(
    () => sse([
      { candidates: [{ content: { parts: [{ text: '{"message":"Calling' }] } }] },
      { error: { message: "Internal error" } },
    ]),
    () => ask("streamAiChat", { json: true, messages: user("x") }),
  );
  assert.deepEqual(result.events.at(-1), { error: "Internal error", done: true });
});

test("a model that refuses a temperature still answers", async () => {
  settings.keys = { openai: "o1" };
  const controller = loadController();
  const { calls } = await withProvider(
    ({ body }) =>
      body.temperature === undefined
        ? { status: 200, data: { choices: [{ message: { content: "ok" } }] } }
        : failure(400, "Unsupported value: 'temperature' does not support 0.2 with this model."),
    async () => {
      for (let i = 0; i < 2; i += 1) {
        const res = fakeRes();
        await controller.completeAiChat(
          { body: { provider: "openai", model: "gpt-5-mini", temperature: 0.2, messages: user("x") }, profile: {} },
          res,
        );
        assert.equal(res.body.text, "ok");
      }
    },
  );
  assert.equal(calls.length, 3);
});

test("the next key is used when one is over its limit, and stays last for a while", async () => {
  settings.keys = { gemini: "g1,g2" };
  const controller = loadController();
  const { calls } = await withProvider(
    ({ url }) => (url.endsWith("key=g1") ? failure(429, "Quota exceeded") : gemini("ok")),
    async () => {
      const options = { apiKey: "g1,g2", model: "gemini-3.8-flash", messages: user("x"), maxTokens: 100 };
      assert.equal(await controller.completeGemini(options), "ok");
      assert.equal(await controller.completeGemini(options), "ok");
    },
  );
  assert.deepEqual(calls.map((call) => call.url.slice(-2)), ["g1", "g2", "g2"]);
});

test("a stream that stops sending is ended", async () => {
  const { readSse } = require("../utils/aiProviderUtils");
  const stream = new Readable({ read() {} });
  stream.push('data: {"a":1}\n\n');
  const seen = [];
  await assert.rejects(readSse(stream, (event) => seen.push(event), { idleMs: 60 }), /stopped responding/);
  assert.deepEqual(seen, [{ a: 1 }]);
});
