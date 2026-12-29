const axios = require("axios");
const {
  completeCursorAgent,
  listCursorModels,
  warmupCursorAgent,
} = require("../utils/cursorAgentClient");
const {
  publicAiStatus,
  getProviderKey,
  isProviderEnabled,
  providerForFeature,
} = require("../utils/aiSettingsStore");
const { completeClaude, jsonText, streamClaude } = require("../utils/claudeClient");
const {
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
  wait,
  withoutKeys,
} = require("../utils/aiProviderUtils");
const { shrinkForAi } = require("../utils/imageVariants");

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const GROK_URL = "https://api.x.ai/v1/chat/completions";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const OLLAMA_URL = `${String(process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434/v1").replace(/\/+$/, "")}/chat/completions`;
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 180000;
const OLLAMA_MAX_TOKENS = Number(process.env.OLLAMA_MAX_TOKENS) || 220;
const OLLAMA_NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 2048;
// Gemini may take longer on the first request or while the provider is busy.
// Keep this configurable, but never use the old 8-second cap for AI captions.
const GEMINI_JSON_TIMEOUT_MS = Number(process.env.GEMINI_JSON_TIMEOUT_MS) || 30000;
const GEMINI_STREAM_TIMEOUT_MS = Number(process.env.GEMINI_STREAM_TIMEOUT_MS) || 30000;
const OPENAI_TIMEOUT_MS = Number(process.env.OPENAI_TIMEOUT_MS) || 30000;
// A stream that stops sending for this long is ended (the timeouts above only
// cover the wait for the first byte).
const STREAM_IDLE_MS = Number(process.env.AI_STREAM_IDLE_MS) || 25000;
const MODEL_QUIRK_TTL_MS = 60 * 60 * 1000;
// Used when the configured model has been retired by Google (HTTP 404).
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-flash-latest";
const isRetiredGeminiModel = (status, data) =>
  status === 404 ||
  /no longer available|is not found|not supported for generatecontent/i.test(
    String(data?.error?.message || ""),
  );
const isThinkingConfigError = (status, data) =>
  status === 400 && /thinking/i.test(String(data?.error?.message || ""));
const isSchemaConfigError = (status, data) =>
  status === 400 && /schema/i.test(String(data?.error?.message || ""));
const isSafetyConfigError = (status, data) =>
  status === 400 && /safety|harm_category|threshold/i.test(String(data?.error?.message || ""));
const parseProviderKeys = (value = "") =>
  [...new Set(String(value || "").split(/[,\r\n]+/).map(key => key.trim()).filter(Boolean))];
// A key that just hit its limit goes to the back of the queue for a minute, so
// the next request does not lose a round trip on it.
const coolingKeys = new Map();
const coolKey = (key) => remember(coolingKeys, key, Date.now() + 60 * 1000);
const keysByAvailability = (keys) => {
  const now = Date.now();
  const cooling = (key) => (coolingKeys.get(key) || 0) > now;
  return [...keys.filter((key) => !cooling(key)), ...keys.filter(cooling)];
};
const isRateLimitError = (status, data, error) => {
  // The text of any other refusal can repeat what the person sent.
  if (status && ![403, 429].includes(Number(status))) return false;
  const message = String(data?.error?.message || data?.message || error?.message || "").toLowerCase();
  return status === 429 ||
    /rate limit|rate_limit|too many requests|quota|resource exhausted/.test(message);
};

const logAiResponse = ({ provider, model, response, text, toolCalls = [] }) => {
  if (process.env.AI_CALL_LOGGING === "false") return;
  const choice = response?.choices?.[0];
  console.log("[AI] Response", {
    provider,
    model,
    finishReason: choice?.finish_reason || null,
    textLength: String(text || "").length,
    toolCalls: toolCalls.map((call) => call?.function?.name || call?.name).filter(Boolean),
    usage: response?.usage
      ? {
          promptTokens: response.usage.prompt_tokens,
          completionTokens: response.usage.completion_tokens,
          totalTokens: response.usage.total_tokens,
        }
      : undefined,
  });
};

const logAiRequest = ({ callId, transport, provider, model, userId, messages, json, temperature, maxTokens }) => {
  if (process.env.AI_CALL_LOGGING === "false") return;
  // Lengths only: these are people's private messages.
  const lastMessage = messages?.[messages.length - 1];
  console.log("[AI] Request", {
    callId,
    transport,
    provider,
    model,
    userId,
    messageCount: Array.isArray(messages) ? messages.length : 0,
    lastMessageLength: messageText(lastMessage?.content).length,
    json,
    temperature,
    maxTokens,
  });
};

const logAiCall = ({ callId, provider, model, userId, startedAt, text, error }) => {
  if (process.env.AI_CALL_LOGGING === "false") return;
  if (error) {
    console.warn("[AI] Error", {
      callId,
      provider,
      model,
      userId,
      durationMs: Date.now() - startedAt,
      status: error?.status || error?.response?.status,
      error: errorDetail(error),
    });
    return;
  }
  console.log("[AI] Complete", {
    callId,
    provider,
    model,
    userId,
    durationMs: Date.now() - startedAt,
    textLength: String(text || "").length,
  });
};

/** What went wrong in the provider's own words, for the log only. */
const errorDetail = (error) => {
  const fromApi =
    error?.response?.data?.error?.message ||
    error?.response?.data?.message ||
    error?.response?.data?.error;
  const raw =
    typeof fromApi === "string"
      ? fromApi
      : error?.message || (fromApi ? JSON.stringify(fromApi) : "");
  return withoutKeys(raw || "AI request failed");
};

/** An error whose text is written for the person who asked. */
const askError = (status, message) => Object.assign(new Error(message), { status, expose: true });

/**
 * What the person who asked gets to see: `{ status, message }`. A provider's
 * own text names the owner's account, its limits and its bills, so it stays in
 * the log. Never 401 or 403: the apps take those for the end of the session.
 * The website looks for "rate limit" and "timed out" before it asks again.
 */
const publicAiError = (error, { ownKey = false } = {}) => {
  const status = Number(error?.status || error?.response?.status) || 0;
  const said = errorDetail(error);
  if (error?.expose) return { status: status || 400, message: error.message };
  if (error?.refusal) return { status: 422, message: "The AI can't help with this request. Try asking in a different way." };
  if (isRateLimitError(status, null, error)) {
    return ownKey
      ? { status: 429, message: "Your AI key has reached its rate limit. Try again in a minute." }
      : { status: 429, message: "The AI has reached its rate limit. Try again in a minute." };
  }
  if ([408, 504].includes(status) || error?.code === "ECONNABORTED" || /timeout|timed out|too long to answer|stopped responding/i.test(said)) {
    return { status: status === 504 ? 504 : 502, message: "The AI request timed out. Try again." };
  }
  if (status === 413 || (status === 400 && /context.?length|maximum context|too many tokens|prompt is too long|input token count/i.test(said))) {
    return { status: 413, message: "This is too much for the AI at once. Send less text." };
  }
  if (ownKey) {
    if (isAccountError(error)) return { status: 400, message: "Your AI key was not accepted, or its account has no credit. Check it in the AI settings." };
    if (status === 404) return { status: 400, message: "This AI model is not available with your key. Pick another one in the AI settings." };
  }
  return { status: 502, message: "AI could not answer right now. Please try again." };
};

const openAiTextFromChoice = (choice) => {
  const content = choice?.message?.content;
  if (typeof content === "string" && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("")
      .trim();
  }
  return "";
};

const usesCompletionTokens = (model = "") =>
  /^(gpt-5|o[1-4]|gpt-4\.1)/i.test(String(model));

const toOpenAiMessages = (system, messages = []) => {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  for (const msg of messages) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    if (!Array.isArray(msg.content)) {
      const content = String(msg.content || "");
      if (content.trim()) out.push({ role, content });
      continue;
    }
    const parts = msg.content.filter(
      (part) =>
        (part?.type === "text" && String(part.text || "").trim()) ||
        (part?.type === "image_url" && part.image_url?.url),
    );
    if (!parts.length) continue;
    // Text-only models refuse a list of parts, so send plain text when there
    // is no image.
    out.push({
      role,
      content: parts.some((part) => part.type === "image_url") ? parts : messageText(parts),
    });
  }
  return out;
};

// Cuts the part about the JSON shape out of the prompt: from the first opening
// sentence to the first closing one after it. Looked for one after the other,
// because one pattern for both starts again at every opening sentence, which
// takes hours for a prompt that is made of them.
const JSON_SHAPE_START = /Always return ONLY strict JSON with this shape:/i;
const JSON_SHAPE_END = /Use an empty actions array for questions and normal responses\.\s*/i;
const withoutJsonShape = (system) => {
  const start = system.search(JSON_SHAPE_START);
  if (start < 0) return system;
  const rest = system.slice(start);
  const end = JSON_SHAPE_END.exec(rest);
  return end ? system.slice(0, start) + rest.slice(end.index + end[0].length) : system;
};

const toGroqSystem = (system = "") =>
  `${withoutJsonShape(String(system))
    .trim()}\nUse the registered functions for app actions. Never call a function named "json"; return a concise JSON response only when no function is needed.`;

const OLLAMA_SYSTEM_CHARS = 5000;
// Keeps both ends of a long system prompt: the rules come first and the
// user's own context (contacts, date) comes last.
const clipOllamaSystem = (system = "") => {
  const text = String(system || "");
  if (text.length <= OLLAMA_SYSTEM_CHARS) return text;
  return `${text.slice(0, 3600)}\n...\n${text.slice(-(OLLAMA_SYSTEM_CHARS - 3605))}`;
};
const clipOllamaMessages = (messages = []) =>
  messages.slice(-4).map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((part) =>
          part?.type === "text"
            ? { ...part, text: String(part.text || "").slice(-1200) }
            : part,
        )
      : String(message.content || "").slice(-1200),
  }));

const buildOpenAiBody = ({
  model,
  system,
  messages,
  json,
  temperature,
  maxTokens,
  useTools,
  providerLabel,
  stream = false,
  outputCap,
}) => {
  const isOllama = providerLabel === "Ollama";
  // Groq's GPT-OSS models reason before they answer; "low" keeps them fast and
  // the extra tokens keep the reasoning from using up the reply.
  const reasons = providerLabel === "Groq" && /gpt-oss/i.test(String(model));
  // Its picture model answers straight away when told not to reason.
  const direct = providerLabel === "Groq" && /^qwen\//i.test(String(model));
  const bounded = isOllama && stream;
  const tokens = bounded
    ? Math.min(maxTokens, OLLAMA_MAX_TOKENS)
    : (outputCap || outputTokens(json || useTools, maxTokens)) + (reasons ? 300 : 0);
  const body = {
    model,
    messages: toOpenAiMessages(
      useTools ? toGroqSystem(system) : bounded ? clipOllamaSystem(system) : system,
      useTools ? messages.slice(-4) : bounded ? clipOllamaMessages(messages) : messages,
    ),
    temperature,
    ...(stream ? { stream: true } : {}),
    ...(reasons ? { reasoning_effort: "low" } : direct ? { reasoning_effort: "none" } : {}),
  };
  if (json && !useTools) body.response_format = { type: "json_object" };
  if (useTools) {
    body.tools = OPENAI_AGENT_TOOLS;
    body.tool_choice = "auto";
    body.parallel_tool_calls = true;
  }
  if (useTools || reasons || usesCompletionTokens(model)) {
    body.max_completion_tokens = tokens;
  } else {
    body.max_tokens = tokens;
  }
  if (isOllama && stream) {
    body.options = { num_ctx: OLLAMA_NUM_CTX, num_predict: tokens };
  }
  return body;
};

// Options a model is known to refuse, so only the first request pays for
// finding out. Learned with the server's key only, here and below: what happens
// to a request with somebody's own key must not change the answers for others.
const openAiQuirks = new Map();

const postOpenAi = async ({ endpoint, apiKey, ownKey, body, providerLabel, signal }) => {
  const stream = Boolean(body.stream);
  const quirkKey = `${endpoint}|${body.model}`;
  const known = openAiQuirks.get(quirkKey);
  if (known && known.until > Date.now()) {
    known.messages.forEach((message) => relaxOpenAiBody(body, message));
  }
  let retried = false;
  for (let relaxed = 0; ; ) {
    let response;
    try {
      response = await axios.post(endpoint, body, {
        ...keepAliveAgents,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        timeout: providerLabel === "Ollama" ? OLLAMA_TIMEOUT_MS : OPENAI_TIMEOUT_MS,
        ...(stream ? { responseType: "stream" } : {}),
        validateStatus: () => true,
        signal,
      });
    } catch (error) {
      if (retried || signal?.aborted || !isConnectionError(error)) throw error;
      retried = true;
      await wait(250);
      continue;
    }
    if (response.status < 400) return response;

    const data = stream ? await readErrorBody(response.data) : response.data;
    const message =
      providerErrorMessage(data) ||
      data?.message ||
      `${providerLabel} failed with HTTP ${response.status}`;
    if (response.status === 400 && relaxed < 4 && relaxOpenAiBody(body, message)) {
      relaxed += 1;
      if (!ownKey && /temperature|max_tokens/i.test(message)) {
        const messagesSoFar = openAiQuirks.get(quirkKey)?.messages || [];
        remember(openAiQuirks, quirkKey, {
          until: Date.now() + MODEL_QUIRK_TTL_MS,
          messages: [...new Set([...messagesSoFar, message])].slice(-4),
        });
      }
      continue;
    }
    if (!retried && isTransientStatus(response.status, data)) {
      retried = true;
      await wait(350);
      continue;
    }
    const error = new Error(String(message).slice(0, 400));
    error.status = response.status;
    throw error;
  }
};

const extractOpenAiText = (data) =>
  String(
    data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text || "",
  ).trim();

const completeOpenAiWithKey = async ({
  apiKey,
  ownKey,
  endpoint = OPENAI_URL,
  providerLabel = "ChatGPT",
  useTools = false,
  signal,
  ...request
}) => {
  const { model } = request;
  const response = await postOpenAi({
    endpoint,
    apiKey,
    ownKey,
    providerLabel,
    signal,
    body: buildOpenAiBody({ ...request, providerLabel, useTools }),
  });

  const choice = response.data?.choices?.[0];
  const text =
    (useTools && openAiToolCallIntent(choice?.message?.tool_calls)) ||
    openAiTextFromChoice(choice) ||
    extractOpenAiText(response.data);
  logAiResponse({
    provider: providerLabel,
    model,
    response: response.data,
    text,
    toolCalls: choice?.message?.tool_calls || [],
  });
  if (!text) {
    throw new Error(`${providerLabel} returned an empty reply`);
  }
  return text;
};

// Groq counts its limits per model, so when one model is over its limit the
// other one usually still answers.
const GROQ_BACKUP_MODELS = {
  "openai/gpt-oss-120b": "openai/gpt-oss-20b",
  "openai/gpt-oss-20b": "openai/gpt-oss-120b",
};

// Runs a request with each key in turn while the provider reports that the
// key is over its limit.
const withOpenAiKeys = async (options, run) => {
  const keys = keysByAvailability(parseProviderKeys(options.apiKey));
  let lastError;
  for (const apiKey of keys) {
    try {
      return await run({ ...options, apiKey });
    } catch (error) {
      lastError = error;
      if (!isRateLimitError(error.status || error.response?.status, error.response?.data, error)) {
        throw error;
      }
      coolKey(apiKey);
    }
  }
  const backup = options.providerLabel === "Groq" && GROQ_BACKUP_MODELS[options.model];
  if (backup && keys.length) {
    return run({ ...options, model: backup, apiKey: keys[0] });
  }
  throw lastError || new Error("AI request failed");
};

const completeOpenAi = (options) => withOpenAiKeys(options, completeOpenAiWithKey);

const extractGeminiText = (data, { trim = true } = {}) => {
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((part) => part?.text || "")
    .join("");
  return trim ? text.trim() : text;
};

const parseGeminiKeys = (value = "") =>
  [
    ...new Set(
      String(value)
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean),
    ),
  ];

const isGeminiQuotaError = (status, data) => {
  const apiStatus = String(data?.error?.status || "").toUpperCase();
  const message = String(data?.error?.message || "").toLowerCase();
  return (
    status === 429 ||
    apiStatus === "RESOURCE_EXHAUSTED" ||
    message.includes("quota") ||
    message.includes("rate limit") ||
    message.includes("resource exhausted")
  );
};

const GEMINI_AGENT_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "navigate",
        description: "Navigate anywhere in Connect. Use exact routes: Home, Connects, Videos, Message, Menu, Tasks, ConnectProfile, or VpnBrowser. For nested screens, include params such as {screen:'Camera'}, {screen:'Gallery'}, {screen:'MediaPlayer'}, {screen:'Downloads'}, {screen:'Facebook'}, {screen:'YouTube'}, {screen:'Cricbuzz'}, {screen:'GoogleMaps'}, or {screen:'GoogleContacts'}. For the current user's profile use route Menu with params {screen:'MyProfile'}.",
        parameters: {
          type: "OBJECT",
          properties: {
            route: { type: "STRING", description: "Registered screen route." },
            params: { type: "OBJECT", description: "Optional nested screen parameters." },
          },
          required: ["route"],
        },
      },
      {
        name: "fitness_dashboard",
        description: "Open the user's private Fitness dashboard.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "fitness_recommendations",
        description: "Get personalized food recommendations using the user's private Fitness targets and today's totals.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "fitness_progress",
        description: "Get the user's private daily, weekly, or monthly Fitness progress.",
        parameters: {
          type: "OBJECT",
          properties: { period: { type: "STRING", description: "daily, weekly, or monthly" } },
        },
      },
      {
        name: "log_fitness_meal",
        description: "Save a confirmed Fitness meal for the user. Ask for missing nutrition values instead of inventing them.",
        parameters: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING" },
            calories: { type: "NUMBER" },
            proteinG: { type: "NUMBER" },
            carbsG: { type: "NUMBER" },
            fatG: { type: "NUMBER" },
            fiberG: { type: "NUMBER" },
            mealType: { type: "STRING", description: "breakfast, lunch, dinner, or snack" },
          },
          required: ["name", "calories", "proteinG", "carbsG", "fatG"],
        },
      },
      {
        name: "log_fitness_weight",
        description: "Log the user's current body weight in kilograms.",
        parameters: {
          type: "OBJECT",
          properties: { weightKg: { type: "NUMBER" }, note: { type: "STRING" } },
          required: ["weightKg"],
        },
      },
      {
        name: "create_fitness_reminder",
        description: "Create a private Fitness reminder. Time must be HH:mm, such as 08:00.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: { type: "STRING" },
            time: { type: "STRING" },
            type: { type: "STRING", description: "meal, water, workout, weight, or custom" },
            message: { type: "STRING" },
          },
          required: ["title", "time"],
        },
      },
      {
        name: "ask_fitness_coach",
        description: "Ask the private Fitness coach for safe wellness guidance based on backend-calculated numbers.",
        parameters: { type: "OBJECT", properties: { question: { type: "STRING" } }, required: ["question"] },
      },
      {
        name: "search_users",
        description: "Search Connect users by name. Never invent a user ID.",
        parameters: {
          type: "OBJECT",
          properties: { query: { type: "STRING" } },
          required: ["query"],
        },
      },
      {
        name: "view_profile",
        description: "Open a user's profile using a resolved ID or name.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "open_chat",
        description: "Open a conversation with a resolved user.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "send_message",
        description: "Send a message to a resolved Connect user. Understand English, Bangla, and Banglish recipient requests (for example, 'message Atik and say call me when available' or 'Atik ke message dao'). Put only the intended message body in messageText; translate it to the user's requested language when they explicitly ask. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
            messageText: { type: "STRING" },
          },
          required: ["messageText"],
        },
      },
      {
        name: "start_audio_call",
        description: "Start an audio call with a resolved user. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "start_video_call",
        description: "Start a video call with a resolved user. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "follow_user",
        description: "Follow a resolved Connect user. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "unfollow_user",
        description: "Unfollow a resolved Connect user. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "block_user",
        description: "Block a resolved Connect user. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "unblock_user",
        description: "Unblock a resolved Connect user. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: { type: "STRING" },
            userName: { type: "STRING" },
          },
        },
      },
      {
        name: "search_video",
        description: "Search registered Connect watch videos by caption. Use this before play_video when the user names a video instead of providing an ID.",
        parameters: {
          type: "OBJECT",
          properties: { query: { type: "STRING" } },
          required: ["query"],
        },
      },
      {
        name: "play_video",
        description: "Play a selected registered video by its exact videoId returned by search_video.",
        parameters: {
          type: "OBJECT",
          properties: { videoId: { type: "STRING" } },
          required: ["videoId"],
        },
      },
      {
        name: "search_youtube",
        description: "Search YouTube for a video by title or keywords. Use this when the user asks to find a YouTube video.",
        parameters: {
          type: "OBJECT",
          properties: { query: { type: "STRING" } },
          required: ["query"],
        },
      },
      {
        name: "download_youtube",
        description: "Start downloading a YouTube video in the background and open it in Connect's Media Player. Use a query, URL, or YouTube video ID. This is sensitive.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: { type: "STRING", description: "YouTube title or search keywords." },
            url: { type: "STRING", description: "A YouTube watch, shorts, live, embed, or youtu.be URL." },
            videoId: { type: "STRING", description: "The YouTube video ID." },
            title: { type: "STRING" },
            thumbnail: { type: "STRING" },
            quality: { type: "NUMBER", description: "Requested video height, such as 720 or 1080." },
            audioOnly: { type: "BOOLEAN" },
          },
        },
      },
      {
        name: "view_tasks",
        description: "Open the user's Tasks screen to view their tasks.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "create_task",
        description: "Create a task for the authenticated user.",
        parameters: {
          type: "OBJECT",
          properties: { text: { type: "STRING", description: "Task text." } },
          required: ["text"],
        },
      },
      {
        name: "update_task",
        description: "Edit or complete an existing task. Provide taskId when known, otherwise provide taskQuery matching the task text.",
        parameters: {
          type: "OBJECT",
          properties: {
            taskId: { type: "STRING" },
            taskQuery: { type: "STRING", description: "Unique text fragment identifying the task." },
            text: { type: "STRING" },
            completed: { type: "BOOLEAN" },
          },
        },
      },
      {
        name: "create_auto_reply_rule",
        description: "When the user explicitly asks you to remember an automatic reply rule, save it. On a future incoming message from that person, the app will send the specified reply. Understand English, Bangla, and Banglish instructions.",
        parameters: {
          type: "OBJECT",
          properties: {
            triggerUserName: { type: "STRING", description: "Connect whose incoming messages trigger the reply." },
            replyText: { type: "STRING", description: "Exact reply to send." },
          },
          required: ["triggerUserName", "replyText"],
        },
      },
      {
        name: "start_ludo",
        description: "Open and start a Ludo game in Connect.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "start_chess",
        description: "Open and start a Chess game in Connect.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "start_carrom",
        description: "Open and start a Carrom game in Connect.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "start_chor_police",
        description: "Open and start a Chor Police game in Connect.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "start_call_break",
        description: "Open and start a Call Break game in Connect.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "start_pool",
        description: "Open and start an 8 Ball Pool game in Connect.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "start_voice_input",
        description: "Start hands-free voice input for the Connect AI Agent.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "stop_voice_input",
        description: "Stop hands-free voice input for the Connect AI Agent.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "speak_text",
        description: "Read a short piece of text aloud using the device voice.",
        parameters: {
          type: "OBJECT",
          properties: { messageText: { type: "STRING" } },
          required: ["messageText"],
        },
      },
      {
        name: "stop_speaking",
        description: "Stop the Connect AI Agent from speaking.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "logout",
        description: "Log the authenticated user out of Connect. This is sensitive.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "clear_agent_chat",
        description: "Delete the saved Connect AI Agent conversation. This is sensitive.",
        parameters: { type: "OBJECT", properties: {} },
      },
    ],
  },
];

const functionCallIntent = (parts) => {
  const actions = (parts || [])
    .map((part) => part?.functionCall)
    .filter(Boolean)
    .map((call, index) => {
      const parameters =
        call.args && typeof call.args === "object" ? { ...call.args } : {};
      if (parameters.messageText && !parameters.message) {
        parameters.message = parameters.messageText;
      }
      return {
        id: `gemini-${index + 1}`,
        action: String(call.name || "").toUpperCase(),
        status: "pending",
        parameters,
      };
    });
  return actions.length
    ? JSON.stringify({
        type: "action",
        message: "ঠিক আছে, কাজটি করছি।",
        speak: true,
        requires_confirmation: false,
        actions,
      })
    : "";
};

const OPENAI_AGENT_TOOLS = GEMINI_AGENT_TOOLS[0].functionDeclarations.map(
  (declaration) => ({
    type: "function",
    function: {
      name: declaration.name,
      description: declaration.description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(declaration.parameters?.properties || {}).map(
            ([name, value]) => [name, { ...value, type: String(value.type).toLowerCase() }],
          ),
        ),
        ...(declaration.parameters?.required
          ? { required: declaration.parameters.required }
          : {}),
      },
    },
  }),
);

const CLAUDE_AGENT_TOOLS = OPENAI_AGENT_TOOLS.map(({ function: tool }) => ({
  name: tool.name,
  description: tool.description,
  input_schema: tool.parameters,
}));

const openAiToolCallIntent = (toolCalls = []) => {
  const actions = toolCalls.filter((call) => call?.function?.name).map((call, index) => {
    let parameters = {};
    try {
      const parsed = JSON.parse(call.function.arguments || "{}");
      if (parsed && typeof parsed === "object") parameters = parsed;
    } catch (_) {}
    if (parameters.messageText && !parameters.message) {
      parameters.message = parameters.messageText;
    }
    return {
      id: `groq-${index + 1}`,
      action: String(call.function.name).toUpperCase(),
      status: "pending",
      parameters,
    };
  });
  return actions.length
    ? JSON.stringify({
        type: "action",
        message: "Okay, I’m working on that.",
        speak: true,
        requires_confirmation: false,
        actions,
      })
    : "";
};

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/models";
// Thinking makes the agent slow, so ask for none. Models differ in which
// setting they accept; these are tried in order until one is.
const THINKING_CONFIGS = [
  { thinkingBudget: 0 },
  { thinkingLevel: "minimal" },
  { thinkingLevel: "low" },
  null,
];
// What Google answered about a model recently: `retired` models use the
// fallback at once, and `thinkingStep` is the setting above that works.
const geminiModelNotes = new Map();
const noteGeminiModel = (model, note) =>
  remember(geminiModelNotes, model, {
    ...geminiModelNotes.get(model),
    ...note,
    until: Date.now() + MODEL_QUIRK_TTL_MS,
  });
const geminiNotes = (model) => {
  const notes = geminiModelNotes.get(model);
  return notes && notes.until > Date.now() ? notes : {};
};

const buildGeminiBody = ({
  model,
  system,
  messages,
  json,
  temperature,
  maxTokens,
  useTools,
  outputCap,
  responseSchema,
  safetySettings,
}) => ({
  systemInstruction: system ? { parts: [{ text: system }] } : undefined,
  contents: toGeminiContents(messages),
  ...(useTools ? { tools: GEMINI_AGENT_TOOLS } : {}),
  ...(Array.isArray(safetySettings) && safetySettings.length ? { safetySettings } : {}),
  generationConfig: {
    temperature,
    topK: json ? 4 : 12,
    topP: json ? 0.6 : 0.8,
    maxOutputTokens: geminiOutputCap(json, maxTokens, model, outputCap),
    candidateCount: 1,
    ...(json ? { responseMimeType: "application/json" } : {}),
    ...(json && responseSchema ? { responseSchema } : {}),
    ...(/gemini-(2\.5|3)|-latest$/i.test(String(model))
      ? { thinkingConfig: THINKING_CONFIGS[0] }
      : {}),
  },
});

/**
 * Sends a Gemini request and returns the successful response. Handles what
 * used to fail a whole reply: settings the model refuses, a retired model, a
 * key over its quota, a briefly overloaded model and a dropped connection.
 */
const postGemini = async ({ apiKey, ownKey, model, body, json, stream = false, signal }) => {
  const keys = keysByAvailability(parseGeminiKeys(apiKey));
  if (!keys.length) {
    const error = new Error(
      "No Gemini API key is configured. Add it in Connect Admin → Settings → AI.",
    );
    error.status = 400;
    throw error;
  }

  const { generationConfig } = body;
  const useThinkingStep = (step) => {
    if (THINKING_CONFIGS[step]) generationConfig.thinkingConfig = THINKING_CONFIGS[step];
    else delete generationConfig.thinkingConfig;
  };
  let activeModel = geminiNotes(model).retired ? GEMINI_FALLBACK_MODEL : model;
  if (generationConfig.thinkingConfig && geminiNotes(activeModel).thinkingStep) {
    useThinkingStep(geminiNotes(activeModel).thinkingStep);
  }
  let keyIndex = 0;
  let busyRetries = 0;
  let lastError = null;

  while (keyIndex < keys.length) {
    const method = stream ? "streamGenerateContent?alt=sse&" : "generateContent?";
    let response;
    try {
      response = await axios.post(
        `${GEMINI_API}/${encodeURIComponent(activeModel)}:${method}key=${encodeURIComponent(keys[keyIndex])}`,
        body,
        {
          ...keepAliveAgents,
          timeout: json ? GEMINI_JSON_TIMEOUT_MS : GEMINI_STREAM_TIMEOUT_MS,
          ...(stream ? { responseType: "stream" } : {}),
          validateStatus: () => true,
          signal,
        },
      );
    } catch (error) {
      if (busyRetries || signal?.aborted || !isConnectionError(error)) throw error;
      busyRetries += 1;
      await wait(250);
      continue;
    }
    if (response.status < 400) return { response, model: activeModel };

    const { status } = response;
    const data = stream ? await readErrorBody(response.data) : response.data;
    if (isThinkingConfigError(status, data) && generationConfig.thinkingConfig) {
      const step = THINKING_CONFIGS.indexOf(generationConfig.thinkingConfig) + 1;
      useThinkingStep(step);
      if (!ownKey) noteGeminiModel(activeModel, { thinkingStep: step });
      continue;
    }
    // Some models reject a response schema or custom safety thresholds; retry
    // without them rather than failing the request.
    if (isSchemaConfigError(status, data) && generationConfig.responseSchema) {
      delete generationConfig.responseSchema;
      continue;
    }
    if (isSafetyConfigError(status, data) && body.safetySettings) {
      delete body.safetySettings;
      continue;
    }
    if (isRetiredGeminiModel(status, data) && activeModel !== GEMINI_FALLBACK_MODEL) {
      console.warn(`[ai] Gemini model ${activeModel} unavailable; using ${GEMINI_FALLBACK_MODEL}`);
      if (!ownKey) noteGeminiModel(activeModel, { retired: true });
      activeModel = GEMINI_FALLBACK_MODEL;
      continue;
    }
    lastError = new Error(
      providerErrorMessage(data) || `Gemini failed with HTTP ${status}`,
    );
    lastError.status = status;
    if (isGeminiQuotaError(status, data)) {
      coolKey(keys[keyIndex]);
      keyIndex += 1;
      continue;
    }
    if (isTransientStatus(status, data) && busyRetries < 2) {
      busyRetries += 1;
      // Still busy after one retry: the fallback model usually has room.
      if (busyRetries === 2) {
        if (activeModel === GEMINI_FALLBACK_MODEL) throw lastError;
        activeModel = GEMINI_FALLBACK_MODEL;
      }
      await wait(350);
      continue;
    }
    throw lastError;
  }
  throw lastError || new Error("Gemini request failed");
};

const completeGemini = async ({
  apiKey,
  ownKey,
  model,
  json,
  useTools = false,
  // Optional, for trusted backend callers: a larger output clamp, a JSON response
  // schema, custom safety thresholds, and `withMeta` to receive
  // { text, finishReason, blockReason, model } instead of an "empty reply" error.
  withMeta = false,
  signal,
  ...request
}) => {
  const { response, model: activeModel } = await postGemini({
    apiKey,
    ownKey,
    model,
    json,
    signal,
    body: buildGeminiBody({ ...request, model, json, useTools }),
  });
  const candidate = response.data?.candidates?.[0];
  const text =
    functionCallIntent(candidate?.content?.parts) || extractGeminiText(response.data);
  if (withMeta) {
    return {
      text,
      finishReason: candidate?.finishReason || null,
      blockReason: response.data?.promptFeedback?.blockReason || null,
      model: activeModel,
    };
  }
  if (!text) throw new Error("Gemini returned an empty reply");
  return text;
};

// Claude's app actions become the same plan as every other provider's.
const claudeReply = ({ text, toolCalls }) =>
  openAiToolCallIntent(
    toolCalls.map(({ name, input }) => ({ function: { name, arguments: JSON.stringify(input) } })),
  ) || text;

const completeClaudeText = async ({ useTools = false, ...request }) =>
  claudeReply(await completeClaude({ ...request, tools: useTools ? CLAUDE_AGENT_TOOLS : undefined }));

const streamClaudeText = async ({ useTools = false, ...request }) =>
  claudeReply(await streamClaude({ ...request, tools: useTools ? CLAUDE_AGENT_TOOLS : undefined }));

const PROVIDER_LABELS = { grok: "Grok", groq: "Groq", ollama: "Ollama", openai: "ChatGPT" };
const PROVIDER_ENDPOINTS = {
  grok: GROK_URL,
  groq: GROQ_URL,
  ollama: OLLAMA_URL,
  openai: OPENAI_URL,
};
// Other providers to try when the chosen one cannot answer, fastest first.
// Cursor (slow cloud agents) and Ollama (only on the developer's PC) are left
// out: they are used only when the user picks them.
const FALLBACK_PROVIDERS = ["groq", "gemini", "claude", "openai", "grok"];
const CHAT_PROVIDERS = ["gemini", "claude", "openai", "cursor", "grok", "groq", "ollama"];
const UNKNOWN_PROVIDER = "Provider must be gemini, claude, openai, cursor, grok, groq, or ollama";
// A provider whose account or key is refused (no credit, bad key) is tried last
// for a few minutes, so every reply does not wait for the same refusal.
const PROVIDER_DOWN_MS = 5 * 60 * 1000;
const providerDownUntil = new Map();
// Remembered per key: a new key saved by the admin is used at once.
const accountOf = ({ provider, apiKey }) => `${provider}:${apiKey}`;
const isProviderDown = (candidate) => (providerDownUntil.get(accountOf(candidate)) || 0) > Date.now();
// By the status. The text only counts where it is the provider's own: that of a
// refused request can repeat what the person sent, and one person must not be
// able to switch a provider off for everybody. Groq names its billing page in
// every "too fast for a minute" answer.
const isAccountError = (error) => {
  const status = Number(error?.status || error?.response?.status) || 0;
  const said = String(error?.message || "");
  if (status === 403) return !/violat|guideline|safety|policy/i.test(said);
  if ([401, 402].includes(status)) return true;
  if (status === 400) return /^(Claude: )?(api key (not valid|expired)|incorrect api key|your credit balance)/i.test(said);
  // "Retry in 17s" is a limit per minute, not an empty account.
  if ((status && status !== 429) || /(try again|retry) in/i.test(said)) return false;
  return /credits? (are|is) depleted|credit balance|exceeded your current quota/i.test(said);
};

const hasImages = (messages) =>
  (messages || []).some(
    (message) =>
      Array.isArray(message?.content) &&
      message.content.some((part) => part?.type === "image_url"),
  );

// Groq's chat models cannot see pictures; this one can (at most 3 at a time).
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b";
const AI_PHOTO_SIDE = 1024;
const DATA_IMAGE = /^data:image\/[^;,]+;base64,/i;

// One after the other, for everybody together: imageVariants works on two
// pictures at a time for the whole site, and the AI must leave one place free.
const MAX_WAITING_PICTURES = 60;
let waitingPictures = 0;
let pictureTurn = Promise.resolve();
const shrinkInTurn = (buffer) => {
  if (waitingPictures >= MAX_WAITING_PICTURES) throw askError(503, "AI is busy with other pictures right now. Try again in a minute.");
  waitingPictures += 1;
  const small = pictureTurn.then(() => shrinkForAi(buffer, AI_PHOTO_SIDE));
  pictureTurn = small.catch(() => null).then(() => {
    waitingPictures -= 1;
  });
  return small;
};

/** Photos straight from a phone are several MB: more than Groq accepts. */
const shrinkMessageImages = (messages) =>
  Promise.all(
    messages.map(async (message) => {
      if (!hasImages([message])) return message;
      const content = await Promise.all(
        message.content.map(async (part) => {
          const url = part?.type === "image_url" ? String(part.image_url?.url || "") : "";
          if (!DATA_IMAGE.test(url)) return part;
          const small = await shrinkInTurn(Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
          return small && small.buffer.length * 1.34 < url.length
            ? { ...part, image_url: { url: `data:${small.mimeType};base64,${small.buffer.toString("base64")}` } }
            : part;
        }),
      );
      return { ...message, content };
    }),
  );

/** The chosen provider first, then every enabled and configured alternative. */
const providerCandidates = async ({ provider, model, apiKey, messages, models = {} }) => {
  const pictures = hasImages(messages);
  const modelFor = (name, usual) => (name === "groq" && pictures ? GROQ_VISION_MODEL : usual);
  // Someone using their own key asked for exactly that provider.
  if (apiKey) return [{ provider, model: modelFor(provider, model), apiKey, ownKey: true }];
  const status = await publicAiStatus();
  const chosen = { provider, model: modelFor(provider, model), apiKey: await getProviderKey(provider) };
  const others = [];
  for (const name of FALLBACK_PROVIDERS) {
    if (name === provider || status.enabled?.[name] === false) continue;
    if (!status.configured?.[name] || !status.models?.[name]) continue;
    others.push({
      provider: name,
      model: modelFor(name, models[name] || status.models[name]),
      apiKey: await getProviderKey(name),
    });
  }
  const all = [chosen, ...others].filter((item) => item.apiKey && item.model);
  return [
    ...all.filter((item) => !isProviderDown(item)),
    ...all.filter((item) => isProviderDown(item)),
  ];
};

/**
 * Runs the request with the first provider that answers. `run` gets one
 * candidate; `canRetry` stops the search once part of a reply was sent.
 */
const runWithFallback = async (candidates, run, { signal, canRetry = () => true } = {}) => {
  let firstError = null;
  for (const candidate of candidates) {
    try {
      const text = await run(candidate);
      providerDownUntil.delete(accountOf(candidate));
      return { text, provider: candidate.provider, model: candidate.model };
    } catch (error) {
      // A refusal is an answer: asking someone else would only work around it.
      if (signal?.aborted || error?.refusal) throw error;
      firstError = firstError || error;
      if (candidates.length > 1 && isAccountError(error)) {
        remember(providerDownUntil, accountOf(candidate), Date.now() + PROVIDER_DOWN_MS);
      }
      if (!canRetry()) throw error;
      if (candidate !== candidates[candidates.length - 1]) {
        console.warn(
          `[ai] ${candidate.provider} failed (${errorDetail(error).slice(0, 120)}); trying another provider`,
        );
      }
    }
  }
  throw firstError || new Error("AI request failed");
};

const openAiOptionsFor = ({ provider, useTools }) => ({
  endpoint: PROVIDER_ENDPOINTS[provider] || OPENAI_URL,
  providerLabel: PROVIDER_LABELS[provider] || "ChatGPT",
  useTools: provider === "groq" && useTools,
});

/** One complete answer from the candidate, whichever provider it is. */
const completeWith = (candidate, request, { useTools = false } = {}) => {
  if (candidate.provider === "gemini") return completeGemini({ ...request, ...candidate, useTools });
  if (candidate.provider === "claude") return completeClaudeText({ ...request, ...candidate, useTools });
  return completeOpenAi({
    ...request,
    ...candidate,
    ...openAiOptionsFor({ provider: candidate.provider, useTools }),
  });
};

/** Same, but the answer is written piece by piece through `onDelta`. */
const streamWith = (candidate, request, { useTools = false } = {}) => {
  if (candidate.provider === "gemini") return streamGeminiProvider({ ...request, ...candidate, useTools });
  if (candidate.provider === "claude") return streamClaudeText({ ...request, ...candidate, useTools });
  return streamOpenAi({
    ...request,
    ...candidate,
    ...openAiOptionsFor({ provider: candidate.provider, useTools }),
  });
};

exports.getAiProviders = async (req, res) => {
  let status;
  try {
    status = await publicAiStatus();
  } catch (error) {
    console.error("[ai] settings could not be read:", error?.message || error);
    return res.status(503).json({ message: "AI is not available right now. Please try again." });
  }
  let models = [];
  try {
    models = await listCursorModels();
  } catch (_) {
    models = [];
  }
  // Every one of these is a paid cloud machine: only when people will need it.
  if (status.configured?.cursor && status.enabled?.cursor !== false && status.defaultProvider === "cursor") {
    warmupCursorAgent().catch(() => {});
  }
  return res.status(200).json({
    defaultProvider: status.defaultProvider,
    enabled: status.enabled,
    models: status.models,
    configured: status.configured,
    gemini: { configured: status.configured.gemini },
    claude: { configured: Boolean(status.configured.claude) },
    openai: { configured: status.configured.openai },
    cursor: {
      configured: status.configured.cursor,
      models,
    },
    grok: { configured: status.configured.grok },
    groq: { configured: status.configured.groq },
    ollama: { configured: status.configured.ollama },
  });
};

// The longest prompt of the apps is about 16,000 characters, a long chat to
// catch up on about 10,000, and they send one picture at a time.
const MAX_SYSTEM_CHARS = 60000;
const MAX_TEXT_CHARS = 100000;
const MAX_MESSAGES = 200;
const MAX_PICTURES = 10;
const MAX_ANSWER_TOKENS = 4096;
const MAX_KEY_CHARS = 2000;
const MAX_OWN_KEYS = 5;
const WEB_IMAGE = /^https:\/\/[^\s]{1,2000}$/i;

const readPart = (part) => {
  if (typeof part === "string") return { type: "text", text: part };
  if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
  const url = part?.type === "image_url" ? part.image_url?.url : null;
  if (typeof url !== "string" || !(DATA_IMAGE.test(url) || WEB_IMAGE.test(url))) return null;
  return { type: "image_url", image_url: { url } };
};

const readMessages = (value) => {
  const list = Array.isArray(value) ? value : [];
  if (list.length > MAX_MESSAGES) throw askError(400, "This chat is too long for the AI. Start a new one.");
  let characters = 0;
  let pictures = 0;
  const messages = list
    .filter((message) => message && typeof message === "object")
    .map(({ role, content }) => {
      const parts = Array.isArray(content) ? content.map(readPart).filter(Boolean) : null;
      const text = parts ? "" : ["string", "number"].includes(typeof content) ? String(content) : "";
      characters += parts ? messageText(parts).length : text.length;
      pictures += parts ? parts.filter((part) => part.type === "image_url").length : 0;
      return { role: role === "assistant" ? "assistant" : "user", content: parts || text };
    });
  if (characters > MAX_TEXT_CHARS) throw askError(413, "This is too much text for the AI at once. Send less text.");
  if (pictures > MAX_PICTURES) throw askError(400, `The AI can look at ${MAX_PICTURES} pictures at a time. Send fewer.`);
  return messages;
};

/** The person's own keys, a few separated by commas. */
const readOwnKeys = (value) => {
  if (typeof value !== "string") return "";
  if (value.length > MAX_KEY_CHARS) throw askError(400, "This AI key is not valid.");
  return parseProviderKeys(value).slice(0, MAX_OWN_KEYS).join(",");
};

/** The request of /complete and /complete-stream, checked. */
const readAiRequest = (body) => {
  const system = typeof body?.system === "string" ? body.system : "";
  if (system.length > MAX_SYSTEM_CHARS) throw askError(413, "This is too much text for the AI at once. Send less text.");
  const temperature = Number(body?.temperature ?? 0.7);
  const maxTokens = Math.round(Number(body?.maxTokens));
  return {
    provider: String(body?.provider || "").slice(0, 20).toLowerCase(),
    model: typeof body?.model === "string" ? body.model.trim().slice(0, 100) : "",
    apiKey: readOwnKeys(body?.apiKey),
    system,
    messages: readMessages(body?.messages),
    json: Boolean(body?.json),
    temperature: Number.isFinite(temperature) ? Math.min(2, Math.max(0, temperature)) : 0.7,
    maxTokens: maxTokens > 0 ? Math.min(maxTokens, MAX_ANSWER_TOKENS) : 1024,
    // Server tool list stays on by default (older mobile builds rely on it);
    // clients that plan from their own action catalog send useTools:false.
    useTools: body?.useTools !== false,
  };
};

/**
 * The model that answers a request with the server's key: the one asked for
 * when it is offered or configured, else the one the admin configured.
 */
const allowedModel = async ({ provider, model, apiKey }) => {
  // Ollama runs on the developer's own PC and costs nothing.
  if (apiKey || provider === "ollama" || OFFERED_MODELS[provider]?.includes(model)) return model;
  return (await publicAiStatus()).models?.[provider] || model;
};

exports.completeAiChat = async (req, res) => {
  const callId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = Date.now();
  let provider = "";
  let model = "";
  let userId = "";
  let ownKey = false;
  // Nobody waits for the answer any more: stop asking for it.
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.on("close", onClose);
  try {
    const asked = readAiRequest(req.body);
    const { system, messages, json, temperature, maxTokens, useTools, apiKey } = asked;
    provider = asked.provider;
    model = asked.model;
    ownKey = Boolean(apiKey);
    userId = String(req.profile?._id || req.profile?.user?._id || "");
    logAiRequest({
      callId,
      transport: "complete",
      provider,
      model,
      userId,
      messages,
      json,
      temperature,
      maxTokens,
    });

    if (!CHAT_PROVIDERS.includes(provider)) {
      return res.status(400).json({ message: UNKNOWN_PROVIDER });
    }

    const enabled = await isProviderEnabled(provider);
    if (!enabled) {
      return res.status(400).json({
        message: `${provider} is disabled in Connect Admin AI settings`,
      });
    }

    if (provider === "cursor") {
      const text = await completeCursorAgent({
        model,
        system,
        messages,
        json,
        userId,
      });
      logAiCall({ callId, provider, model, userId, startedAt, text });
      return res.status(200).json({
        text,
        provider,
        model: model || "default",
      });
    }

    if (!model) {
      return res.status(400).json({ message: "Model is required" });
    }
    model = await allowedModel({ provider, model, apiKey });
    const candidates = await providerCandidates({ provider, model, apiKey, messages });
    if (!candidates.length) {
      return res.status(400).json({
        message: `No API key configured for ${provider}. Add it in Connect Admin → Settings → AI.`,
      });
    }

    const request = {
      system,
      messages: await shrinkMessageImages(messages),
      json,
      temperature,
      maxTokens,
      signal: abort.signal,
    };
    const result = await runWithFallback(
      candidates,
      (candidate) => completeWith(candidate, request, { useTools }),
      { signal: abort.signal },
    );

    logAiCall({ callId, ...result, userId, startedAt });
    return res.status(200).json(result);
  } catch (error) {
    logAiCall({ callId, provider, model, userId, startedAt, error });
    if (res.headersSent || abort.signal.aborted) return undefined;
    const { status, message } = publicAiError(error, { ownKey });
    return res.status(status).json({ message });
  } finally {
    res.off("close", onClose);
  }
};

// Reused by trusted backend workflows; API keys are resolved server-side by the caller.
exports.completeGemini = completeGemini;

// "Please try again in 17.6s" / "in 1m2.5s" / "in 350ms", in milliseconds.
const retryDelay = (error) => {
  const match = /try again in (?:(\d+)m(?!s))?([\d.]+)(ms|s)/i.exec(String(error?.message || ""));
  if (!match) return null;
  return Number(match[1] || 0) * 60000 + Number(match[2]) * (match[3] === "ms" ? 1 : 1000);
};
// All users share the picture model's limit per minute: a short wait gives an
// answer where giving up at once would give an error.
const MAX_LIMIT_WAIT_MS = 25 * 1000;

// JSON the providers without schema support are asked for in words.
const withSchemaText = (system, schema) =>
  `${system || ""}\n\nReply with ONLY one JSON object, no other text, in exactly this JSON schema:\n${JSON.stringify(schema)}`.trim();

// Gemini writes the same schema with upper-case types and without the rest.
const toGeminiSchema = (schema) => {
  if (!schema || typeof schema !== "object") return schema;
  const { additionalProperties, type, properties, items, ...rest } = schema;
  return {
    ...rest,
    ...(type ? { type: String(type).toUpperCase() } : {}),
    ...(properties
      ? { properties: Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, toGeminiSchema(value)])) }
      : {}),
    ...(items ? { items: toGeminiSchema(items) } : {}),
  };
};

const forCandidate = ({ schema, effort, timeoutMs, maxTokens, ...request }, { provider }) => {
  if (provider === "claude") return { ...request, schema, effort, timeoutMs, maxTokens };
  if (!schema) return { ...request, maxTokens };
  const shared = { ...request, json: true, maxTokens, outputCap: maxTokens };
  return provider === "gemini"
    ? { ...shared, responseSchema: toGeminiSchema(schema) }
    : { ...shared, system: withSchemaText(request.system, schema) };
};

/**
 * One answer for a feature of this server (auto posts, captions, fitness, ...):
 * `{ text, provider, model }`. The provider is `provider` when given, otherwise
 * the one the admin chose for `feature`; when it cannot answer, the other
 * configured ones are tried. `fallback: false` never asks another provider.
 *
 * `models` names another model for a provider, also when it only helps out.
 * `schema` (plain JSON schema) returns JSON text; `effort` is how hard Claude
 * works on it.
 */
const completeForFeature = async ({
  feature,
  provider: wanted = "",
  model = "",
  models = {},
  system,
  messages,
  json = false,
  schema,
  effort,
  temperature = 0.6,
  maxTokens = 1024,
  timeoutMs,
  signal,
  fallback = true,
}) => {
  const status = await publicAiStatus();
  const usable = (name) =>
    FALLBACK_PROVIDERS.includes(name) && status.enabled?.[name] !== false && Boolean(status.configured?.[name]);
  const first = wanted && wanted !== "default" ? wanted : await providerForFeature(feature);
  const provider = fallback
    ? [first, status.defaultProvider, ...FALLBACK_PROVIDERS].find(usable)
    : [first].find(usable);
  if (!provider) {
    throw Object.assign(new Error("No AI provider is set up"), { status: 503, code: "AI_NOT_CONFIGURED" });
  }
  const request = { system, messages, json, schema, effort, temperature, maxTokens, timeoutMs, signal };
  for (let attempt = 0; ; attempt += 1) {
    const all = await providerCandidates({
      provider,
      model: (provider === first && model) || models[provider] || status.models?.[provider],
      models,
      messages,
    });
    const candidates = fallback ? all : all.filter((candidate) => candidate.provider === provider);
    let overLimit = null;
    try {
      return await runWithFallback(
        candidates,
        (candidate) =>
          completeWith(candidate, forCandidate(request, candidate))
            .then((text) => (schema ? jsonText(text) : text))
            .catch((error) => {
              if (isRateLimitError(error.status, null, error)) overLimit = overLimit || error;
              throw error;
            }),
        { signal },
      );
    } catch (error) {
      // "Busy" says more than another provider's missing credit.
      const delay = overLimit && retryDelay(overLimit);
      if (attempt || delay === null || delay > MAX_LIMIT_WAIT_MS || signal?.aborted) {
        throw overLimit ? Object.assign(overLimit, { status: 429 }) : error;
      }
      await wait(delay + 300);
      if (signal?.aborted) throw error;
    }
  }
};

exports.completeForFeature = completeForFeature;

/**
 * One answer about pictures, from the first provider that can see them.
 * `photos` are small `{ mimeType, buffer }` pictures (see shrinkForAi);
 * `history` holds earlier `{ role, content }` turns.
 */
exports.completeWithPhotos = ({ system, text, photos = [], history = [], feature = "captions", maxTokens = 300, ...options }) =>
  completeForFeature({
    ...options,
    feature,
    system,
    maxTokens,
    messages: [
      ...history,
      {
        role: "user",
        content: [
          { type: "text", text },
          ...photos.map(({ mimeType, buffer }) => ({
            type: "image_url",
            image_url: { url: `data:${mimeType};base64,${buffer.toString("base64")}` },
          })),
        ],
      },
    ],
  });

const openSse = (res) => {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();
};

const writeSse = (res, payload) => {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  if (typeof res.flush === "function") res.flush();
};

const closeSse = (res, payload) => {
  writeSse(res, payload);
  if (!res.writableEnded) res.end();
};

const streamOpenAiWithKey = async (options) => {
  const {
    apiKey,
    ownKey,
    onDelta,
    signal,
    endpoint = OPENAI_URL,
    providerLabel = "ChatGPT",
    useTools = false,
    ...request
  } = options;
  const { model, json } = request;
  const response = await postOpenAi({
    endpoint,
    apiKey,
    ownKey,
    providerLabel,
    signal,
    body: buildOpenAiBody({ ...request, providerLabel, useTools, stream: true }),
  });

  let text = "";
  let lastChoice = null;
  let streamError = "";
  const toolCalls = new Map();
  await readSse(
    response.data,
    (payload) => {
      streamError = providerErrorMessage(payload) || streamError;
      // A chunk without a choice (usage totals, errors) carries no text.
      const choice = payload?.choices?.[0];
      if (!choice) return;
      lastChoice = choice;
      const delta = choice.delta;
      const streamedToolCalls =
        delta?.tool_calls ||
        (delta?.function_call ? [{ index: 0, function: delta.function_call }] : []);
      if (useTools && streamedToolCalls.length) {
        streamedToolCalls.forEach((call) => {
          const index = call.index || 0;
          const current = toolCalls.get(index) || {
            id: call.id,
            type: "function",
            function: { name: "", arguments: "" },
          };
          current.function.name += call.function?.name || "";
          current.function.arguments += call.function?.arguments || "";
          toolCalls.set(index, current);
        });
        return;
      }
      const content = messageText(delta?.content);
      if (!content) return;
      text += content;
      onDelta(text);
    },
    { idleMs: providerLabel === "Ollama" ? OLLAMA_TIMEOUT_MS : STREAM_IDLE_MS },
  );

  const calls = [...toolCalls.values()];
  const reply =
    (useTools && openAiToolCallIntent(calls)) || openAiTextFromChoice(lastChoice) || text;
  logAiResponse({
    provider: providerLabel,
    model,
    response: { choices: [lastChoice] },
    text: reply,
    toolCalls: calls,
  });
  // Half of a JSON plan is worse than an error: it would be read as an answer.
  if (streamError && (!reply.trim() || (json && !isCompleteJson(reply)))) {
    throw new Error(streamError.slice(0, 400));
  }
  if (!reply.trim()) {
    if (useTools) {
      // Some Groq models occasionally close an SSE response after emitting
      // only metadata. Retry once without streaming so the normal response
      // parser can recover a text reply or complete tool call.
      return completeOpenAiWithKey({ ...request, apiKey, ownKey, endpoint, providerLabel, useTools, signal });
    }
    throw new Error(`${providerLabel} returned an empty reply`);
  }
  return reply;
};

const streamOpenAi = (options) => withOpenAiKeys(options, streamOpenAiWithKey);

const streamGeminiProvider = async ({
  apiKey,
  ownKey,
  model,
  json,
  onDelta,
  signal,
  useTools = false,
  ...request
}) => {
  const { response } = await postGemini({
    apiKey,
    ownKey,
    model,
    json,
    signal,
    stream: true,
    body: buildGeminiBody({ ...request, model, json, useTools }),
  });

  let text = "";
  let streamError = "";
  const functionCalls = [];
  await readSse(
    response.data,
    (payload) => {
      streamError = providerErrorMessage(payload) || streamError;
      (payload?.candidates?.[0]?.content?.parts || []).forEach((part) => {
        if (part?.functionCall) functionCalls.push(part);
      });
      const chunk = extractGeminiText(payload, { trim: false });
      if (!chunk) return;
      text += chunk;
      onDelta(text);
    },
    { idleMs: STREAM_IDLE_MS },
  );
  const calledIntent = functionCallIntent(functionCalls);
  if (calledIntent) return calledIntent;
  if (!text.trim() || (streamError && json && !isCompleteJson(text))) {
    throw new Error(streamError.slice(0, 400) || "Gemini returned an empty reply");
  }
  return text;
};

exports.streamAiChat = async (req, res) => {
  const callId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = Date.now();
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.on("close", onClose);

  let provider = "";
  let model = "";
  let ownKey = false;
  try {
    const asked = readAiRequest(req.body);
    const { system, messages, json, temperature, maxTokens, useTools, apiKey } = asked;
    provider = asked.provider;
    model = asked.model;
    ownKey = Boolean(apiKey);
    const userId = String(req.profile?._id || req.profile?.user?._id || "");
    logAiRequest({
      callId,
      transport: "stream",
      provider,
      model,
      userId,
      messages,
      json,
      temperature,
      maxTokens,
    });

    if (!CHAT_PROVIDERS.includes(provider)) {
      return res.status(400).json({ message: UNKNOWN_PROVIDER });
    }

    const enabled = await isProviderEnabled(provider);
    if (!enabled) {
      return res.status(400).json({
        message: `${provider} is disabled in Connect Admin AI settings`,
      });
    }

    let text = "";
    const onDelta = (next) => {
      text = String(next || "");
      writeSse(res, { text });
    };

    if (provider === "cursor") {
      openSse(res);
      text = await completeCursorAgent({
        model,
        system,
        messages,
        json,
        userId,
        onDelta,
      });
      logAiCall({ callId, provider, model, userId, startedAt, text });
      closeSse(res, { text, done: true, provider, model: model || "default" });
      return;
    }

    if (!model) {
      return res.status(400).json({ message: "Model is required" });
    }
    model = await allowedModel({ provider, model, apiKey });
    const candidates = await providerCandidates({ provider, model, apiKey, messages });
    if (!candidates.length) {
      return res.status(400).json({
        message: `No API key configured for ${provider}. Add it in Connect Admin → Settings → AI.`,
      });
    }

    openSse(res);
    const request = {
      system,
      messages: await shrinkMessageImages(messages),
      json,
      temperature,
      maxTokens,
      onDelta,
      signal: abort.signal,
    };
    const result = await runWithFallback(
      candidates,
      (candidate) => streamWith(candidate, request, { useTools }),
      // Once part of a reply is on screen, a second one must not follow it.
      { signal: abort.signal, canRetry: () => !text },
    );

    logAiCall({ callId, ...result, userId, startedAt });
    closeSse(res, { ...result, done: true });
  } catch (error) {
    logAiCall({
      callId,
      provider,
      model,
      userId: String(req.profile?._id || req.profile?.user?._id || ""),
      startedAt,
      error,
    });
    const { status, message } = publicAiError(error, { ownKey });
    if (!res.headersSent) return res.status(status).json({ message });
    closeSse(res, { error: message, done: true });
  } finally {
    res.off("close", onClose);
  }
};

exports.warmupAiChat = async (req, res) => {
  try {
    if (!(await isProviderEnabled("cursor"))) return res.status(200).json({ started: false });
    const model = typeof req.body?.model === "string" ? req.body.model.trim().slice(0, 100) : "";
    const result = await warmupCursorAgent({ model });
    return res.status(200).json(result);
  } catch (error) {
    return res.status(200).json({ started: false });
  }
};
