// Minimal Anthropic Messages API client for the AI Content Studio.
const axios = require("axios");

const API = "https://api.anthropic.com/v1";
const VERSION = "2023-06-01";
const TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS) || 90000;

const headers = (apiKey) => ({
  "x-api-key": apiKey,
  "anthropic-version": VERSION,
  "content-type": "application/json",
});

const apiError = (response, fallback) => {
  const message = response?.data?.error?.message || response?.data?.message || fallback;
  const error = new Error(`Claude: ${String(message).slice(0, 300)}`);
  error.status = response?.status || 502;
  error.type = response?.data?.error?.type || "";
  return error;
};

/** Models this key can use, newest first: [{ id, name }]. */
const listClaudeModels = async (apiKey) => {
  const response = await axios.get(`${API}/models`, {
    headers: headers(apiKey),
    params: { limit: 100 },
    timeout: 20000,
    validateStatus: () => true,
  });
  if (response.status >= 400) throw apiError(response, `HTTP ${response.status}`);
  return (Array.isArray(response.data?.data) ? response.data.data : [])
    .filter((model) => model?.id)
    .map((model) => ({ id: model.id, name: model.display_name || model.id }));
};

// When the configured model is gone (404), pick the closest current one.
let fallbackModel = null;
const pickFallbackModel = async (apiKey, wanted) => {
  if (fallbackModel) return fallbackModel;
  const models = await listClaudeModels(apiKey).catch(() => []);
  const family = /opus|haiku|sonnet/i.exec(String(wanted || ""))?.[0]?.toLowerCase() || "sonnet";
  const pick = models.find((m) => m.id.includes(family)) || models.find((m) => m.id.includes("sonnet")) || models[0];
  fallbackModel = pick?.id || null;
  return fallbackModel;
};

/**
 * One Claude completion. Returns { text, model }.
 */
const completeClaude = async ({ apiKey, model, system, prompt, maxTokens = 2000, temperature = 0.8 }) => {
  if (!apiKey) {
    const error = new Error("Claude is not configured. Add an Anthropic API key in AI Content Studio → Settings.");
    error.status = 400;
    throw error;
  }
  let activeModel = model;
  let triedFallback = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await axios.post(
      `${API}/messages`,
      {
        model: activeModel,
        max_tokens: maxTokens,
        temperature,
        ...(system ? { system } : {}),
        messages: [{ role: "user", content: prompt }],
      },
      { headers: headers(apiKey), timeout: TIMEOUT_MS, validateStatus: () => true },
    );
    if (response.status < 400) {
      const text = (Array.isArray(response.data?.content) ? response.data.content : [])
        .filter((part) => part?.type === "text")
        .map((part) => part.text)
        .join("")
        .trim();
      if (!text) throw new Error("Claude returned an empty reply");
      return { text, model: response.data?.model || activeModel };
    }
    // Some newer models reject `temperature`; retry once without it.
    if (response.status === 400 && temperature !== undefined && /temperature/i.test(response.data?.error?.message || "")) {
      temperature = undefined;
      continue;
    }
    if (response.status === 404 && !triedFallback) {
      triedFallback = true;
      const next = await pickFallbackModel(apiKey, activeModel);
      if (next && next !== activeModel) {
        console.warn(`[ai-studio] Claude model ${activeModel} unavailable; using ${next}`);
        activeModel = next;
        continue;
      }
    }
    throw apiError(response, `HTTP ${response.status}`);
  }
  throw new Error("Claude request failed");
};

module.exports = { completeClaude, listClaudeModels };
