// Gemini native image generation ("Nano Banana") for the AI Content Studio.
// Returns raw image bytes; callers store them with utils/mediaStorage.
const axios = require("axios");

const API = "https://generativelanguage.googleapis.com/v1beta/models";
const TIMEOUT_MS = Number(process.env.GEMINI_IMAGE_TIMEOUT_MS) || 120000;
// Tried in order after the configured model when Google reports it unavailable.
const FALLBACK_MODELS = ["gemini-3.1-flash-image", "gemini-3.1-flash-lite-image", "gemini-2.5-flash-image"];
const ASPECT_RATIOS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]);

const parseKeys = (value = "") =>
  [...new Set(String(value || "").split(/[,\r\n]+/).map((key) => key.trim()).filter(Boolean))];

const errorText = (response) =>
  String(response?.data?.error?.message || `HTTP ${response?.status}`).slice(0, 300);

const isMissingModel = (response) =>
  response.status === 404 || /not found|not supported|no longer available/i.test(errorText(response));
const isQuota = (response) =>
  response.status === 429 || /quota|rate limit|resource exhausted/i.test(errorText(response));
const isImageConfigError = (response) =>
  response.status === 400 && /image_?config|aspect/i.test(errorText(response));

const findImagePart = (data) => {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  for (const part of parts) {
    const inline = part?.inlineData || part?.inline_data;
    if (inline?.data) return { mimeType: inline.mimeType || inline.mime_type || "image/png", data: inline.data };
  }
  return null;
};

/**
 * Generates one image. Returns { buffer, mimeType, model }.
 */
const generateGeminiImage = async ({ apiKey, model, prompt, aspectRatio }) => {
  const keys = parseKeys(apiKey);
  if (!keys.length) {
    const error = new Error("Gemini is not configured. Add a Gemini API key in AI Content Studio → Settings.");
    error.status = 400;
    throw error;
  }
  const models = [...new Set([model, ...FALLBACK_MODELS].filter(Boolean))];
  let useImageConfig = ASPECT_RATIOS.has(aspectRatio);
  let lastError = null;

  for (let m = 0; m < models.length; m += 1) {
    const activeModel = models[m];
    let modelMissing = false;
    for (let k = 0; k < keys.length; k += 1) {
      const body = {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          ...(useImageConfig ? { imageConfig: { aspectRatio } } : {}),
        },
      };
      const response = await axios.post(`${API}/${encodeURIComponent(activeModel)}:generateContent`, body, {
        headers: { "x-goog-api-key": keys[k], "Content-Type": "application/json" },
        timeout: TIMEOUT_MS,
        maxContentLength: 60 * 1024 * 1024,
        maxBodyLength: 60 * 1024 * 1024,
        validateStatus: () => true,
      });
      if (response.status < 400) {
        const image = findImagePart(response.data);
        if (image) return { buffer: Buffer.from(image.data, "base64"), mimeType: image.mimeType, model: activeModel };
        const reason = response.data?.promptFeedback?.blockReason || response.data?.candidates?.[0]?.finishReason;
        lastError = new Error(`Gemini returned no image${reason ? ` (${reason})` : ""}. Try rewording the idea.`);
        lastError.status = 422;
        break;
      }
      if (useImageConfig && isImageConfigError(response)) {
        // Older image models ignore or reject the aspect ratio option
        useImageConfig = false;
        k -= 1;
        continue;
      }
      lastError = new Error(`Gemini image: ${errorText(response)}`);
      lastError.status = response.status;
      if (isMissingModel(response)) {
        modelMissing = true;
        break;
      }
      if (!isQuota(response)) throw lastError;
    }
    if (!modelMissing) break;
    console.warn(`[ai-studio] Gemini image model ${activeModel} unavailable; trying the next one`);
  }
  throw lastError || new Error("Gemini image generation failed");
};

module.exports = { generateGeminiImage, ASPECT_RATIOS };
