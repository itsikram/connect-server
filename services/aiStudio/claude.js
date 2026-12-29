// Claude for the AI Content Studio: one prompt in, one text out. The calls
// themselves are made by utils/claudeClient.js, shared with every AI feature.
const { completeClaude: complete, listClaudeModels } = require("../../utils/claudeClient");

/** One Claude completion. Returns { text, model }. */
const completeClaude = async ({ apiKey, model, system, prompt, maxTokens = 2000, effort = "medium", json = false }) => {
  if (!apiKey) {
    const error = new Error("Claude is not configured. Add an Anthropic API key in Settings → AI or in AI Content Studio → Settings.");
    error.status = 400;
    throw error;
  }
  const { text, model: usedModel } = await complete({
    apiKey,
    model,
    system,
    messages: [{ role: "user", content: prompt }],
    json,
    effort,
    maxTokens,
  });
  return { text, model: usedModel || model };
};

module.exports = { completeClaude, listClaudeModels };
