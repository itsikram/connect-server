// The photo behind a generated post, from the picture service the admin chose or
// the best one that is set up. Claude writes but does not make pictures, so
// they always come from one of these.
const axios = require("axios");
const { getProviderKey, isProviderEnabled } = require("../../utils/aiSettingsStore");
const { getStudioKey, resolveModels } = require("../../utils/aiStudioStore");
const { publicGet } = require("../../utils/publicFetch");
const { generateGeminiImage } = require("../aiStudio/geminiImage");
const { ASPECT_RATIOS } = require("./options");

const TIMEOUT_MS = 120000;
const MAX_BYTES = 40 * 1024 * 1024;
const OPENAI_IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-1";
const OPENAI_SIZES = { "4:5": "1024x1536", "9:16": "1024x1536", "16:9": "1536x1024", "1:1": "1024x1024" };

/** The picture at an address from a picture service's answer. */
const download = async (url, get = publicGet) => {
  const response = await get(url, {
    responseType: "arraybuffer",
    timeout: TIMEOUT_MS,
    maxContentLength: MAX_BYTES,
    validateStatus: () => true,
  });
  const mimeType = String(response.headers?.["content-type"] || "").split(";")[0].toLowerCase();
  if (response.status >= 400 || (mimeType && !/^image\/|octet-stream/.test(mimeType))) {
    throw Object.assign(new Error(`The picture service answered with HTTP ${response.status}`), { status: 502, upstream: response.status });
  }
  return { buffer: Buffer.from(response.data), mimeType: /^image\//.test(mimeType) ? mimeType : "image/jpeg" };
};

const fromGemini = async ({ prompt, aspectRatio }) => {
  const [apiKey, models] = await Promise.all([getStudioKey("gemini"), resolveModels()]);
  const { buffer, mimeType, model } = await generateGeminiImage({ apiKey, model: models.geminiImage, prompt, aspectRatio });
  return { buffer, mimeType, model };
};

const fromOpenAi = async ({ prompt, aspectRatio }) => {
  const [apiKey] = String(await getProviderKey("openai")).split(/[,\r\n]+/);
  const response = await axios.post(
    "https://api.openai.com/v1/images/generations",
    { model: OPENAI_IMAGE_MODEL, prompt, size: OPENAI_SIZES[aspectRatio] || "1024x1024", n: 1 },
    {
      headers: { Authorization: `Bearer ${apiKey.trim()}`, "Content-Type": "application/json" },
      timeout: TIMEOUT_MS,
      maxContentLength: MAX_BYTES * 1.4,
      validateStatus: () => true,
    },
  );
  if (response.status >= 400) {
    const detail = String(response.data?.error?.message || `HTTP ${response.status}`).slice(0, 200);
    throw Object.assign(new Error(`ChatGPT pictures: ${detail}`), { status: response.status });
  }
  const image = response.data?.data?.[0];
  if (image?.b64_json) return { buffer: Buffer.from(image.b64_json, "base64"), mimeType: "image/png", model: OPENAI_IMAGE_MODEL };
  if (image?.url) return { ...(await download(image.url)), model: OPENAI_IMAGE_MODEL };
  throw new Error("ChatGPT pictures: no picture came back");
};

const fromOwnService = async ({ prompt, aspectRatio }) => {
  const { width, height } = ASPECT_RATIOS[aspectRatio];
  const response = await axios.post(
    String(process.env.AI_IMAGE_GENERATION_URL).trim(),
    { prompt, width, height },
    { timeout: TIMEOUT_MS, validateStatus: () => true },
  );
  const url = response.data?.url || response.data?.imageUrl || response.data?.data?.url || "";
  if (response.status >= 400 || !url) throw new Error("The configured picture service did not return a picture");
  // The admin's own service may run on this server; an address it names on
  // another host gets no such trust.
  const { origin } = new URL(String(process.env.AI_IMAGE_GENERATION_URL).trim());
  const sameService = String(url).startsWith(`${origin}/`);
  return { ...(await download(url, sameService ? axios.get : undefined)), model: "" };
};

// The free service gives one picture every 45 seconds, so requests take turns.
const FREE_GAP_MS = Number(process.env.FREE_PICTURE_GAP_MS ?? 46000);
let freeTurn = Promise.resolve();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fromPollinations = ({ prompt, aspectRatio }) => {
  const { width, height } = ASPECT_RATIOS[aspectRatio];
  const make = async () => {
    const seed = Math.floor(Math.random() * 1e6);
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 900))}?width=${width}&height=${height}&seed=${seed}&nologo=true`;
    return { ...(await download(url)), model: "" };
  };
  const picture = freeTurn.then(() =>
    make().catch(async (error) => {
      if (![402, 429].includes(error.upstream)) throw error;
      await pause(FREE_GAP_MS);
      return make();
    }),
  );
  freeTurn = picture.then(() => {}, () => {}).then(() => pause(FREE_GAP_MS));
  return picture;
};

const SOURCES = {
  gemini: { make: fromGemini, ready: async () => (await isProviderEnabled("gemini")) && Boolean(await getStudioKey("gemini")) },
  openai: { make: fromOpenAi, ready: async () => (await isProviderEnabled("openai")) && Boolean(await getProviderKey("openai")) },
  configured: { make: fromOwnService, ready: async () => Boolean(String(process.env.AI_IMAGE_GENERATION_URL || "").trim()) },
  free: { make: fromPollinations, ready: async () => true },
};
// Best quality first. The free service needs no key, so there is always one.
const AUTO_ORDER = ["configured", "gemini", "openai", "free"];

const readySources = async () =>
  Object.fromEntries(
    await Promise.all(Object.entries(SOURCES).map(async ([name, { ready }]) => [name, await ready().catch(() => false)])),
  );

// Where the design puts its words, so the photo stays calm there.
const COMPOSITION = {
  poster: "Composition: keep the main subject in the upper half; the lower 45% of the frame is calm and uncluttered.",
  carousel: "Composition: keep the main subject in the upper half; the lower 45% of the frame is calm and uncluttered.",
  tips: "Composition: simple scene with one clear subject in the centre and a soft background.",
  photo: "Composition: one clear focal point, balanced framing.",
};

const photoPrompt = (post, brief) =>
  [
    post.imagePrompt || `An editorial photo about: ${post.topic}.`,
    `Style: ${brief.imageStyle}.`,
    COMPOSITION[post.format] || COMPOSITION.photo,
    "Bright, well exposed, natural light and colours, realistic hands and faces, sharp focus, professional quality.",
    "Absolutely no text, letters, numbers, logos or watermarks.",
  ].join(" ");

/** `{ buffer, mimeType, provider, model }`; throws when no service delivers. */
const makePhoto = async ({ prompt, aspectRatio, source = "auto" }) => {
  const ready = await readySources();
  const wanted = SOURCES[source] ? [source, ...AUTO_ORDER] : AUTO_ORDER;
  const order = [...new Set(wanted)].filter((name) => ready[name]);
  let firstError = null;
  for (const provider of order) {
    try {
      const picture = await SOURCES[provider].make({ prompt, aspectRatio });
      if (!picture.buffer?.length) throw new Error("The picture was empty");
      return { ...picture, provider };
    } catch (error) {
      firstError = firstError || error;
      console.warn(`[social-posts] ${provider} made no picture:`, String(error?.message || error).slice(0, 160));
    }
  }
  throw firstError || new Error("No picture service is set up");
};

module.exports = { download, makePhoto, photoPrompt, readySources };
