// Shared plumbing for the AI provider calls in aiCompleteController: message
// conversion, token limits, SSE reading and the retry rules.
const http = require("http");
const https = require("https");
const { StringDecoder } = require("string_decoder");

// Reusing connections saves a TLS handshake (100-300 ms) on every AI request.
const agentOptions = { keepAlive: true, maxSockets: 100, maxFreeSockets: 10, timeout: 30000 };
const keepAliveAgents = {
  httpAgent: new http.Agent(agentOptions),
  httpsAgent: new https.Agent(agentOptions),
};

// Upper limits for what a client may ask for. A reply that stops early costs
// nothing extra, but a limit that is too low cuts a JSON plan or a Bangla
// translation in half (Bangla needs several times more tokens than English).
const JSON_MIN_TOKENS = 700;
const JSON_MAX_TOKENS = 2048;
const TEXT_MAX_TOKENS = 2048;
// Gemini 3 / "-latest" models may think even with thinkingBudget 0, and
// thought tokens count against maxOutputTokens; add headroom so replies and
// JSON plans are not truncated.
const GEMINI_THINKING_ALLOWANCE = 512;

const outputTokens = (json, maxTokens) => {
  const asked = Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : 1024;
  return json
    ? Math.min(Math.max(asked, JSON_MIN_TOKENS), JSON_MAX_TOKENS)
    : Math.min(asked, TEXT_MAX_TOKENS);
};

// `outputCap` lets trusted callers (e.g. Recovery plans) set the limit.
const geminiOutputCap = (json, maxTokens, model = "", outputCap) =>
  (outputCap || outputTokens(json, maxTokens)) +
  (/gemini-3|-latest$/i.test(String(model)) ? GEMINI_THINKING_ALLOWANCE : 0);

const DATA_IMAGE_RE = /^data:(image\/[^;,]+);base64,(.+)$/s;

/** Plain text of a message whose content may be a string or OpenAI-style parts. */
const messageText = (content) =>
  Array.isArray(content)
    ? content
        .map((part) => (typeof part === "string" ? part : part?.text || ""))
        .join("")
    : String(content ?? "");

const toGeminiParts = (content) => {
  if (!Array.isArray(content)) {
    const text = String(content ?? "");
    return text.trim() ? [{ text }] : [];
  }
  return content.flatMap((part) => {
    if (typeof part === "string") return part.trim() ? [{ text: part }] : [];
    if (part?.type === "text" && String(part.text || "").trim()) {
      return [{ text: String(part.text) }];
    }
    if (part?.type === "image_url" && part.image_url?.url) {
      const match = String(part.image_url.url).match(DATA_IMAGE_RE);
      return match ? [{ inlineData: { mimeType: match[1], data: match[2] } }] : [];
    }
    return [];
  });
};

/** Gemini `contents`: starts with a user turn and never has an empty turn. */
const toGeminiContents = (messages) => {
  const contents = [];
  for (const msg of messages || []) {
    const role = msg?.role === "assistant" ? "model" : "user";
    if (!contents.length && role !== "user") continue;
    const parts = toGeminiParts(msg?.content);
    if (parts.length) contents.push({ role, parts });
  }
  return contents;
};

const providerErrorMessage = (payload) => {
  const error = payload?.error;
  if (!error) return "";
  return String(
    (typeof error === "string" ? error : error.message) || "The AI provider failed",
  );
};

/**
 * Reads a provider's SSE stream. Characters split across network chunks are
 * joined before decoding (Bangla letters are 3 bytes each). `idleMs` ends a
 * stream that stops sending: axios only times out until the headers arrive.
 */
const readSse = async (stream, onEvent, { idleMs = 0 } = {}) => {
  if (!stream) return;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const processPart = (part) => {
    const dataLines = [];
    for (const line of String(part).split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    const raw = dataLines.join("\n");
    if (!raw || raw === "[DONE]") return;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    onEvent(payload);
  };

  let idleTimer = null;
  const armIdleTimer = () => {
    if (!idleMs) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const error = new Error("The AI provider stopped responding. Try again.");
      error.status = 504;
      stream.destroy?.(error);
    }, idleMs);
  };

  armIdleTimer();
  try {
    for await (const chunk of stream) {
      armIdleTimer();
      buffer += typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk));
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || "";
      parts.forEach(processPart);
    }
  } finally {
    clearTimeout(idleTimer);
  }
  buffer += decoder.end();
  if (buffer.trim()) processPart(buffer);
};

/** Body of a failed streaming response, parsed when it is JSON. */
const readErrorBody = async (stream) => {
  if (!stream?.on) return null;
  const chunks = [];
  try {
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // Gemini wraps a streamed error in an array.
    return Array.isArray(parsed) ? parsed[0] || null : parsed;
  } catch {
    return null;
  }
};

/** The provider is busy or briefly down: trying again usually works. */
const isTransientStatus = (status, data) =>
  [500, 502, 503, 504, 529].includes(Number(status)) ||
  /overloaded|high demand|temporarily unavailable/i.test(providerErrorMessage(data));

/** The connection broke before any answer (e.g. a reused socket was closed). */
const isConnectionError = (error) =>
  !error?.response &&
  (["ECONNRESET", "EPIPE", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "ERR_NETWORK"].includes(
    error?.code,
  ) ||
    /socket hang up/i.test(String(error?.message || "")));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isCompleteJson = (text) => {
  try {
    JSON.parse(String(text || "").trim());
    return true;
  } catch {
    return false;
  }
};

/**
 * Removes or renames the one request option an OpenAI-compatible model
 * refused (newer models only take the default temperature, some need
 * max_completion_tokens, ...). Returns true when the request changed and is
 * worth sending again.
 */
const relaxOpenAiBody = (body, message = "") => {
  const text = String(message);
  if (/temperature/i.test(text) && body.temperature !== undefined) {
    delete body.temperature;
    return true;
  }
  if (/max_tokens/i.test(text) && body.max_tokens !== undefined) {
    body.max_completion_tokens = body.max_tokens;
    delete body.max_tokens;
    return true;
  }
  if (/response_format|json_object|json mode/i.test(text) && body.response_format) {
    delete body.response_format;
    return true;
  }
  if (/tool|function/i.test(text) && body.tools) {
    delete body.tools;
    delete body.tool_choice;
    delete body.parallel_tool_calls;
    return true;
  }
  return false;
};

// Models people can pick in the apps and admins in Connect Admin. With the
// server's key only these and the one the admin configured are used: any other
// name could cost many times more.
const OFFERED_MODELS = {
  gemini: ["gemini-3.8-flash", "gemini-flash-latest", "gemini-3.5-flash", "gemini-3.1-flash-lite", "gemini-flash-lite-latest"],
  claude: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
  openai: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1", "gpt-5-mini", "gpt-5", "o4-mini"],
  grok: ["grok-3-mini", "grok-3"],
  groq: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.6-27b"],
};

/** A provider's error text for the log: short and without keys. */
const withoutKeys = (text) =>
  String(text || "")
    .slice(0, 400)
    .replace(/\b(?:sk|gsk|xai|AIza|key|crsr)[-_][\w*.-]{8,}|\bAIza[\w-]{8,}|\bBearer\s+\S+/gi, "[key]")
    .replace(/([?&]key=)[^&\s]+/gi, "$1[key]");

/** A small memory of things learned: at most `max` entries, the oldest go first. */
const remember = (map, key, value, max = 200) => {
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
};

module.exports = {
  OFFERED_MODELS,
  geminiOutputCap,
  isCompleteJson,
  isConnectionError,
  isTransientStatus,
  keepAliveAgents,
  messageText,
  outputTokens,
  providerErrorMessage,
  readErrorBody,
  readSse,
  relaxOpenAiBody,
  remember,
  toGeminiContents,
  toGeminiParts,
  wait,
  withoutKeys,
};
