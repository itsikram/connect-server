// Runs the real Anthropic SDK against a small stand-in server, so what is
// checked is what would really be sent.
const assert = require("node:assert/strict");
const test = require("node:test");
const { startFakeClaude, message, failure, json, streamed, sse, writeEvents } = require("../test/fakeClaude");

let fake;
let claude;
test.before(async () => {
  fake = await startFakeClaude();
  claude = require("./claudeClient");
});
test.after(() => fake.close());

const ask = { apiKey: "k1", model: "claude-opus-5-6", messages: [{ role: "user", content: "hello" }] };

test("a request has no sampling settings, has room to think and uses the refusal fallback", async () => {
  fake.answer(message("Hi there"));
  const answer = await claude.completeClaude({ ...ask, system: "Be kind", temperature: 0.7, maxTokens: 300 });
  assert.equal(answer.text, "Hi there");
  const { body, headers } = fake.calls[0];
  assert.equal(headers.authorization, "Bearer k1");
  for (const name of ["temperature", "top_p", "top_k", "thinking", "tool_choice"]) assert.equal(body[name], undefined);
  assert.ok(body.max_tokens >= 4000);
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.equal(body.fallbacks, "default");
  assert.match(headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  assert.deepEqual(body.system, [{ type: "text", text: "Be kind" }]);
});

test("models without these settings do not get them", async () => {
  fake.answer(message("ok"));
  await claude.completeClaude({ ...ask, model: "claude-haiku-5-5" });
  await claude.completeClaude({ ...ask, model: "claude-haiku-4-5" });
  assert.equal(fake.calls[0].body.fallbacks, undefined);
  assert.deepEqual(fake.calls[0].body.output_config, { effort: "low" });
  assert.equal(fake.calls[1].body.output_config, undefined);
});

test("messages start and end with the user, and photos become image blocks", () => {
  const messages = claude.toClaudeMessages([
    { role: "assistant", content: "Welcome" },
    { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { role: "assistant", content: "Nice" },
    { role: "user", content: "  " },
  ]);
  assert.deepEqual(messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "Look" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      ],
    },
  ]);
});

test("the fixed part of the agent prompt is marked for the cache", async () => {
  fake.answer(message("ok"));
  const rules = "Rules. ".repeat(600).trim();
  await claude.completeClaude({ ...ask, system: `${rules}\n\nACTIVE CONTEXT:\nlast person: Rahim\n\nTODAY: 2026-12-25` });
  const { system } = fake.calls[0].body;
  assert.equal(system.length, 2);
  assert.deepEqual(system[0], { type: "text", text: rules, cache_control: { type: "ephemeral" } });
  assert.match(system[1].text, /^ACTIVE CONTEXT/);
});

test("JSON is returned without fences or words around it", async () => {
  fake.answer(message('Here it is:\n```json\n{"type":"response","message":"hi"}\n```'));
  const answer = await claude.completeClaude({ ...ask, json: true });
  assert.deepEqual(JSON.parse(answer.text), { type: "response", message: "hi" });
  assert.match(fake.calls[0].body.system[0].text, /valid JSON/);
});

test("a schema is sent in the form Claude accepts, also from a Gemini one", async () => {
  fake.answer(message('{"reply":"ok","tag":null}'));
  await claude.completeClaude({
    ...ask,
    schema: {
      type: "OBJECT",
      properties: {
        reply: { type: "STRING", maxLength: 20 },
        tag: { type: "STRING", nullable: true },
        list: { type: "ARRAY", items: { type: "STRING", enum: ["a"] }, maxItems: 3 },
      },
      required: ["reply"],
      propertyOrdering: ["reply"],
    },
  });
  assert.deepEqual(fake.calls[0].body.output_config.format, {
    type: "json_schema",
    schema: {
      type: "object",
      properties: {
        reply: { type: "string" },
        tag: { type: ["string", "null"] },
        list: { type: "array", items: { type: "string", enum: ["a"] } },
      },
      required: ["reply", "tag", "list"],
      additionalProperties: false,
    },
  });
});

test("app actions are only taken from a finished tool call", async () => {
  const content = [{ type: "tool_use", id: "t1", name: "navigate", input: { route: "Home" } }];
  fake.answer(message(content, { stop_reason: "tool_use" }));
  const tools = [{ name: "navigate", description: "Go", input_schema: { type: "object", properties: {} } }];
  const answer = await claude.completeClaude({ ...ask, tools });
  assert.deepEqual(answer.toolCalls, [{ name: "navigate", input: { route: "Home" } }]);
  fake.answer(message(content, { stop_reason: "max_tokens" }));
  await assert.rejects(claude.completeClaude({ ...ask, tools }), /empty reply/);
});

test("a refusal is marked, and a cut-off JSON answer is an error", async () => {
  fake.answer(message([], { stop_reason: "refusal" }));
  await assert.rejects(claude.completeClaude(ask), (error) => error.refusal === true && error.status === 422);
  fake.answer(message('{"a": "half', { stop_reason: "max_tokens" }));
  await assert.rejects(claude.completeClaude({ ...ask, json: true }), /cut off/);
});

test("an answer that missed the schema is asked for once more", async () => {
  fake.answer((call, res) =>
    json(res, 200, fake.calls.length === 1 ? message("{", { stop_reason: "schema_enforcement_failed" }) : message('{"a":1}')));
  const answer = await claude.completeClaude({ ...ask, schema: { type: "object", properties: { a: { type: "number" } } } });
  assert.equal(answer.text, '{"a":1}');
  assert.equal(fake.calls.length, 2);
});

test("the next key is used when one is refused; other errors are readable", async () => {
  fake.answer((call, res) =>
    call.headers.authorization === "Bearer bad"
      ? json(res, 401, failure("authentication_error", "invalid x-api-key"))
      : json(res, 200, message("from the second key")));
  const answer = await claude.completeClaude({ ...ask, apiKey: "bad, good" });
  assert.equal(answer.text, "from the second key");

  fake.answer((call, res) => json(res, 400, failure("invalid_request_error", "Your credit balance is too low to access the API.")));
  await assert.rejects(claude.completeClaude({ ...ask, apiKey: "empty" }), (error) => error.status === 402 && /^Claude: Your credit/.test(error.message));
  await assert.rejects(claude.completeClaude({ ...ask, apiKey: "" }), /not configured/);
});

test("a list of keys is not tried without end", async () => {
  fake.answer((call, res) => json(res, 401, failure("authentication_error", "invalid x-api-key")));
  const many = Array.from({ length: 200 }, (_, index) => `many${index}`).join(",");
  await assert.rejects(claude.completeClaude({ ...ask, apiKey: many, ownKey: true }), (error) => error.status === 401);
  assert.equal(fake.calls.length, 5);
});

test("words of the person in a refusal are no sign of an empty account", async () => {
  fake.answer((call, res) => json(res, 400, failure("invalid_request_error", 'messages.0: "credit balance billing" is not allowed')));
  await assert.rejects(claude.completeClaude(ask), (error) => error.status === 400);
});

test("a model that an own key may not use stays there for the others", async () => {
  fake.answer((call, res) => {
    if (call.url.startsWith("/v1/models")) {
      return json(res, 200, { data: [{ type: "model", id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" }], has_more: false });
    }
    const refused = call.headers.authorization === "Bearer mine" && call.body.model === "claude-opus-5-6";
    return refused ? json(res, 404, failure("not_found_error", "model: claude-opus-5-6")) : json(res, 200, message("ok"));
  });
  await claude.completeClaude({ ...ask, apiKey: "mine", ownKey: true });
  assert.equal(fake.calls.at(-1).body.model, "claude-haiku-5-5");
  await claude.completeClaude({ ...ask, apiKey: "server" });
  assert.equal(fake.calls.at(-1).body.model, "claude-opus-5-6");
});

test("a very long answer without an end of its code fence is read in no time", () => {
  const startedAt = Date.now();
  claude.jsonText(`\`\`\`json\n${" ".repeat(200000)}x`);
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(claude.jsonText('```json\n{"a":1}\n``` \n'), '{"a":1}');
});

test("a model that is gone is replaced by the newest one of its family", async () => {
  fake.answer((call, res) => {
    if (call.url.startsWith("/v1/models")) {
      return json(res, 200, {
        data: [{ type: "model", id: "claude-opus-5-6", display_name: "Claude Opus 5.6" }, { type: "model", id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" }],
        has_more: false,
      });
    }
    return call.body.model === "claude-haiku-3" ? json(res, 404, failure("not_found_error", "model: claude-haiku-3")) : json(res, 200, message("ok"));
  });
  await claude.completeClaude({ ...ask, model: "claude-haiku-3" });
  assert.equal(fake.calls[fake.calls.length - 1].body.model, "claude-haiku-5-5");
  assert.deepEqual((await claude.listClaudeModels("k1"))[0], { id: "claude-opus-5-6", name: "Claude Opus 5.6" });
});

test("streaming shows the text so far, without the opening code fence", async () => {
  fake.answer((call, res) => sse(res, streamed(["```json\n", '{"message":"আসসা', 'লামু"}', "\n```"])));
  const seen = [];
  const answer = await claude.streamClaude({ ...ask, json: true, onDelta: (text) => seen.push(text) });
  assert.equal(fake.calls[0].body.stream, true);
  assert.equal(seen[0], '{"message":"আসসা');
  assert.equal(answer.text, '{"message":"আসসালামু"}');
});

test("a stream that breaks after some text is not started again", async () => {
  fake.answer((call, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    writeEvents(res, streamed(["Half an ans"]).slice(0, 3));
    res.end(`event: error\ndata: ${JSON.stringify(failure("overloaded_error", "Overloaded"))}\n\n`);
  });
  await assert.rejects(claude.streamClaude({ ...ask, apiKey: "k1,k2", onDelta: () => {} }));
  assert.equal(fake.calls.length, 1);
});

test("stopping the request stops Claude", async () => {
  const abort = new AbortController();
  fake.answer(() => setTimeout(() => abort.abort(), 20));
  await assert.rejects(claude.completeClaude({ ...ask, signal: abort.signal }));
  assert.equal(fake.calls.length, 1);
});

test("the studio sends one prompt and gets text and model back", async () => {
  fake.answer(message('{"ok":true}'));
  const studio = require("../services/aiStudio/claude");
  const result = await studio.completeClaude({ apiKey: "k", model: "claude-sonnet-5-5", system: "Editor", prompt: "hi", temperature: 0.8 });
  assert.deepEqual(result, { text: '{"ok":true}', model: "claude-opus-5-6" });
  assert.deepEqual(fake.calls[0].body.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  assert.equal(fake.calls[0].body.temperature, undefined);
});
