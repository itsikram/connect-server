// Claude (Anthropic) for every AI feature on this server: the AI agent chat,
// JSON answers, photos, app actions and streaming. Uses the official SDK.
//
// Things that differ from the other providers:
// - current models refuse `temperature`/`top_p`, so they are never sent; how
//   hard the model works is set with `effort`;
// - thinking counts against max_tokens, so every request gets extra room;
// - a refusal arrives as a normal answer with stop_reason "refusal".
const { isCompleteJson, remember } = require("./aiProviderUtils");

const TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS) || 90000;
// Ends a stream that stops sending. Longer than for the other providers:
// nothing is sent while the model thinks.
const STREAM_IDLE_MS = Number(process.env.CLAUDE_STREAM_IDLE_MS) || 60000;
const THINKING_ROOM = 6000;
const MAX_OUTPUT_TOKENS = 20000;
// Keys tried for one answer, two requests each at most.
const MAX_KEYS = 5;

// Models whose safety refusals Anthropic can hand to another Claude model.
const REFUSAL_FALLBACK_MODELS = new Set([
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
]);
const REFUSAL_FALLBACK_BETA = "server-side-fallback-2026-07-01";
// Older models without the effort setting.
const NO_EFFORT = /^claude-(3|haiku-4|sonnet-4-[0-5](?!\d)|sonnet-4$|opus-4-[01](?!\d)|opus-4$)/;

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const DATA_IMAGE = /^data:(image\/[^;,]+);base64,(.+)$/s;

const claudeError = (message, status, extra = {}) =>
  Object.assign(new Error(message), { status, ...extra });

// Loaded on first use, so a server without the package still starts.
let sdk = null;
const loadSdk = () => {
  if (!sdk) {
    try {
      sdk = require("@anthropic-ai/sdk");
    } catch (error) {
      console.error("[claude] the @anthropic-ai/sdk package could not be loaded:", error?.message || error);
      throw claudeError("Claude is not available on this server (the Anthropic package is missing).", 503);
    }
  }
  return sdk;
};

const clients = new Map();
const clientFor = (apiKey) => {
  if (!clients.has(apiKey)) {
    const Anthropic = loadSdk();
    if (clients.size > 50) clients.clear();
    clients.set(apiKey, new Anthropic({ apiKey, authToken: null, maxRetries: 1, timeout: TIMEOUT_MS }));
  }
  return clients.get(apiKey);
};

/** One error shape for the callers: a readable message and an HTTP status. */
const toPublicError = (error) => {
  if (error?.claude) return error;
  const Anthropic = loadSdk();
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return claudeError("Claude took too long to answer. Try again.", 504, { claude: true });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return claudeError("Claude could not be reached. Try again.", 502, { claude: true });
  }
  if (error instanceof Anthropic.APIError && error.status) {
    const detail = String(error.apiMessage || error.message || `HTTP ${error.status}`).slice(0, 300);
    // "Your credit balance is too low" is an account problem, not a bad request.
    // Only at the start: further on the text may repeat what the person sent.
    const status = error.type === "billing_error" || /^your credit balance/i.test(detail) ? 402 : error.status;
    return claudeError(`Claude: ${detail}`, status, { claude: true });
  }
  return error;
};

const toClaudeContent = (content) => {
  if (!Array.isArray(content)) {
    const text = String(content ?? "");
    return text.trim() ? [{ type: "text", text }] : [];
  }
  return content.flatMap((part) => {
    if (typeof part === "string") return part.trim() ? [{ type: "text", text: part }] : [];
    if (part?.type === "text") {
      return String(part.text || "").trim() ? [{ type: "text", text: String(part.text) }] : [];
    }
    const url = part?.type === "image_url" ? String(part.image_url?.url || "") : "";
    if (/^https:\/\//i.test(url)) return [{ type: "image", source: { type: "url", url } }];
    const match = url.match(DATA_IMAGE);
    if (!match) return [];
    const mediaType = match[1].toLowerCase().replace("image/jpg", "image/jpeg");
    return IMAGE_TYPES.has(mediaType)
      ? [{ type: "image", source: { type: "base64", media_type: mediaType, data: match[2] } }]
      : [];
  });
};

/** Claude messages: start with a user turn, end with one, and have no empty turn. */
const toClaudeMessages = (messages) => {
  const out = [];
  for (const message of messages || []) {
    const role = message?.role === "assistant" ? "assistant" : "user";
    if (!out.length && role !== "user") continue;
    const content = toClaudeContent(message?.content);
    if (content.length) out.push({ role, content });
  }
  while (out.length && out[out.length - 1].role === "assistant") out.pop();
  return out;
};

// The AI agent's prompt starts with long fixed rules and ends with what
// changes on every request. Marking the fixed part lets Anthropic reuse it, at
// a tenth of the price.
const CHANGING_PART =
  /\n\n(?=KNOWN CONNECTS|THE USER'S OWN PROFILE|ACTIVE CONTEXT|Preferred response language|TODAY:)/;
const JSON_ONLY = "Reply with one valid JSON value only: no other text and no code fences.";

const toSystemBlocks = (system, { jsonOnly = false } = {}) => {
  const text = String(system || "").trim();
  const blocks = [];
  const split = text.search(CHANGING_PART);
  if (split > 3000) {
    blocks.push({ type: "text", text: text.slice(0, split), cache_control: { type: "ephemeral" } });
    blocks.push({ type: "text", text: text.slice(split).trim() });
  } else if (text) {
    blocks.push({ type: "text", text });
  }
  if (jsonOnly) blocks.push({ type: "text", text: JSON_ONLY });
  return blocks;
};

/**
 * A JSON schema Claude accepts, from a plain or a Gemini-style one: lower-case
 * types, every field required and no length or range limits. Keep the limits in
 * the prompt.
 */
const toClaudeSchema = (schema) => {
  if (!schema || typeof schema !== "object") return schema;
  const type = Array.isArray(schema.type) ? schema.type : String(schema.type || "").toLowerCase();
  const out = {};
  if (type && type.length) out.type = schema.nullable === true && !Array.isArray(type) ? [type, "null"] : type;
  if (schema.description) out.description = String(schema.description);
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, value]) => [name, toClaudeSchema(value)]),
    );
    out.required = Object.keys(schema.properties);
    out.additionalProperties = false;
  }
  if (schema.items) out.items = toClaudeSchema(schema.items);
  return out;
};

const buildRequest = ({ model, system, messages, json, schema, tools, effort = "low", maxTokens }) => {
  const claudeMessages = toClaudeMessages(messages);
  if (!claudeMessages.length) throw claudeError("There is no message to answer.", 400, { claude: true });
  const useTools = Array.isArray(tools) && tools.length > 0;
  const systemBlocks = toSystemBlocks(system, { jsonOnly: Boolean(json) && !schema && !useTools });
  const outputConfig = {
    ...(effort && !NO_EFFORT.test(model) ? { effort } : {}),
    ...(schema ? { format: { type: "json_schema", schema: toClaudeSchema(schema) } } : {}),
  };
  return {
    model,
    max_tokens: Math.min(MAX_OUTPUT_TOKENS, (Number(maxTokens) || 1024) + THINKING_ROOM),
    messages: claudeMessages,
    ...(systemBlocks.length ? { system: systemBlocks } : {}),
    ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
    ...(useTools ? { tools } : {}),
    ...(REFUSAL_FALLBACK_MODELS.has(model)
      ? { betas: [REFUSAL_FALLBACK_BETA], fallbacks: "default" }
      : {}),
  };
};

const OPENING_FENCE = /^\s*```(?:json)?[ \t]*\r?\n?/i;

/** The JSON inside a reply, without code fences or words around it. */
const jsonText = (text) => {
  let bare = String(text || "").replace(OPENING_FENCE, "").trim();
  if (bare.endsWith("```")) bare = bare.slice(0, -3).trim();
  if (isCompleteJson(bare)) return bare;
  const start = bare.search(/[{[]/);
  const end = Math.max(bare.lastIndexOf("}"), bare.lastIndexOf("]"));
  const inner = start >= 0 && end > start ? bare.slice(start, end + 1) : "";
  return inner && isCompleteJson(inner) ? inner : bare;
};

const readAnswer = (message, { json, schema }) => {
  const stopReason = message?.stop_reason || null;
  if (stopReason === "refusal") {
    // Not a fault, so no other provider is asked the same thing.
    throw claudeError("Claude can't help with this request. Try asking in a different way.", 422, {
      claude: true,
      refusal: true,
    });
  }
  if (stopReason === "schema_enforcement_failed") {
    throw claudeError("Claude's answer did not have the expected form. Try again.", 502, {
      claude: true,
      retry: true,
    });
  }
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const texts = blocks.filter((block) => block?.type === "text").map((block) => block.text);
  // After a model change halfway, only the last block holds the whole JSON.
  const written = (schema ? texts[texts.length - 1] || "" : texts.join("")).trim();
  const text = json || schema ? jsonText(written) : written;
  const toolCalls =
    stopReason === "tool_use"
      ? blocks
          .filter((block) => block?.type === "tool_use" && block.name)
          .map((block) => ({ name: block.name, input: block.input || {} }))
      : [];
  if (!toolCalls.length) {
    if (!text) throw claudeError("Claude returned an empty reply", 502, { claude: true });
    // Half of a JSON answer is worse than an error: it would be read as an answer.
    if ((json || schema) && stopReason === "max_tokens" && !isCompleteJson(text)) {
      throw claudeError("Claude's answer was cut off. Try again.", 502, { claude: true });
    }
  }
  return { text, toolCalls, stopReason, model: message.model, usage: message.usage || null };
};

const parseKeys = (value) => [
  ...new Set(String(value || "").split(/[,\r\n]+/).map((key) => key.trim()).filter(Boolean)),
];
// A key that just hit its limit goes to the back of the queue for a minute.
const coolingKeys = new Map();
const byAvailability = (keys) => {
  const cooling = (key) => (coolingKeys.get(key) || 0) > Date.now();
  return [...keys.filter((key) => !cooling(key)), ...keys.filter(cooling)];
};

/** Models this key can use, newest first: [{ id, name }]. */
const listClaudeModels = async (apiKey) => {
  const [key] = parseKeys(apiKey);
  if (!key) throw claudeError("Add an Anthropic API key first.", 400, { claude: true });
  try {
    const page = await clientFor(key).models.list({ limit: 100 }, { timeout: 20000 });
    return page.data.filter((model) => model?.id).map((model) => ({ id: model.id, name: model.display_name || model.id }));
  } catch (error) {
    throw toPublicError(error);
  }
};

// When the configured model no longer exists, the closest current one is used.
// Only the server's own key decides that for everybody: what somebody's own key
// may use counts for that person's request alone.
const replacements = new Map();
const replacementFor = async (apiKey, wanted, ownKey) => {
  const known = replacements.get(wanted);
  if (known && known.until > Date.now()) return known.model;
  const models = await listClaudeModels(apiKey).catch(() => []);
  const family = /opus|haiku|sonnet|fable/i.exec(wanted)?.[0]?.toLowerCase() || "sonnet";
  const pick = models.find((model) => model.id.includes(family)) || models[0];
  if (!pick || pick.id === wanted) return null;
  if (!ownKey) remember(replacements, wanted, { model: pick.id, until: Date.now() + 60 * 60 * 1000 });
  return pick.id;
};

/** Runs `send(client, request)` with each key, a current model and one retry. */
const run = async (options, send) => {
  const keys = byAvailability(parseKeys(options.apiKey)).slice(0, MAX_KEYS);
  if (!keys.length) {
    throw claudeError(
      "Claude is not configured. Add an Anthropic API key in Connect Admin → Settings → AI.",
      400,
      { claude: true },
    );
  }
  const known = replacements.get(options.model);
  let model = known && known.until > Date.now() ? known.model : options.model;
  let lastError;
  for (const key of keys) {
    let retried = false;
    for (;;) {
      try {
        return await send(clientFor(key), buildRequest({ ...options, model }));
      } catch (caught) {
        if (options.signal?.aborted) throw caught;
        const error = toPublicError(caught);
        if (error.final) throw error;
        lastError = error;
        if (error.status === 404 && !retried) {
          retried = true;
          const next = await replacementFor(key, model, options.ownKey);
          if (next) {
            console.warn(`[claude] model ${model} is not available; using ${next}`);
            model = next;
            continue;
          }
        }
        if (error.retry && !retried) {
          retried = true;
          continue;
        }
        if (![401, 402, 403, 429].includes(error.status)) throw error;
        remember(coolingKeys, key, Date.now() + 60 * 1000);
        break;
      }
    }
  }
  throw lastError;
};

/**
 * One Claude answer: `{ text, toolCalls, stopReason, model, usage }`.
 *
 * `messages` use the same shape as the other providers (OpenAI-style parts for
 * photos). `json` asks for JSON; `schema` makes Claude follow that shape.
 * `ownKey` says that the key is the person's own, not this server's.
 */
const completeClaude = (options) =>
  run(options, async (client, request) =>
    readAnswer(
      await client.beta.messages.create(request, {
        timeout: options.timeoutMs || TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      options,
    ),
  );

/** Same, but `onDelta(textSoFar)` is called while the answer is written. */
const streamClaude = (options) =>
  run(options, async (client, request) => {
    const stream = client.beta.messages.stream(request, {
      timeout: options.timeoutMs || TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    let text = "";
    let stalled = false;
    let timer = null;
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        stream.abort();
      }, STREAM_IDLE_MS);
    };
    armTimer();
    stream.on("streamEvent", armTimer);
    stream.on("text", (delta) => {
      text += delta;
      const visible = options.json ? text.replace(OPENING_FENCE, "") : text;
      if (visible.trim()) options.onDelta?.(visible);
    });
    try {
      return readAnswer(await stream.finalMessage(), options);
    } catch (error) {
      if (stalled) throw claudeError("Claude stopped responding. Try again.", 504, { claude: true });
      // Part of the answer is already on screen: never start a second one.
      if (text.trim()) throw Object.assign(toPublicError(error), { final: true });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  });

module.exports = {
  completeClaude,
  streamClaude,
  listClaudeModels,
  toClaudeMessages,
  toClaudeSchema,
  jsonText,
};
