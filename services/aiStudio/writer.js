// Copy, scripts and visual prompts for the AI Content Studio, written by Claude
// or Gemini (whichever the admin picks; "auto" prefers Claude and falls back).
const { completeClaude } = require("./claude");
const { getStudioKey, resolveModels } = require("../../utils/aiStudioStore");

const WRITERS = ["auto", "claude", "gemini"];

const SYSTEM = `You are the senior content editor of Connect, a friendly social network.
You create original, scroll-stopping posts that are genuinely useful, surprising or fun.
Rules: no clickbait or spam, no invented statistics or fake quotes, no private data, no real-person likenesses,
no logos or trademarks, nothing hateful, sexual, violent or unsafe. Keep facts accurate and widely accepted.
Always answer with one valid JSON value only — no markdown, no commentary.`;

const extractJson = (text, opener = "{") => {
  const cleaned = String(text || "")
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const closer = opener === "{" ? "}" : "]";
    const start = cleaned.indexOf(opener);
    const end = cleaned.lastIndexOf(closer);
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error("The AI reply was not valid JSON");
  }
};

const languageOf = (options) =>
  String(options.language || "English").toLowerCase() === "custom"
    ? options.customLanguage || "English"
    : options.language || "English";

const buildContentPrompt = (kind, options) => {
  const language = languageOf(options);
  const lines = [
    `Create one ${kind === "video" ? "short vertical video post" : kind === "image" ? "image post" : "text post"} for Connect.`,
    `Idea / brief from the admin: ${options.idea || "choose a fresh, broadly appealing topic"}`,
    `Language for all audience-facing text (caption, hashtags, headline, script): ${language}. Do not translate it to English.`,
    `Tone: ${options.tone || "engaging"}. Format: ${options.format || "your best choice (tip, did-you-know, myth vs fact, mini story, top-3 list, challenge, quote)"}.`,
  ];
  if (options.audience) lines.push(`Audience: ${String(options.audience).slice(0, 200)}.`);
  if (options.instructions) lines.push(`Extra instructions: ${String(options.instructions).slice(0, 1000)}`);
  const fields = [
    `"title": internal title, max 8 words`,
    `"hook": the first line that stops the scroll`,
    kind === "text"
      ? `"caption": the full post, 250-1200 characters, short paragraphs, may use a few emojis, ends with a natural question or call to action`
      : `"caption": 80-600 characters, starts with the hook, adds real value, may use a few emojis`,
    `"hashtags": array of up to ${Math.min(8, Math.max(0, Number(options.maxHashtags ?? 5)))} short relevant hashtags without #`,
    `"category": one lowercase word such as technology, lifestyle, education, humor, business, health, travel, food, sports, motivation`,
  ];
  if (kind === "image") {
    fields.push(
      `"imagePrompt": a rich English prompt for an image model: subject, composition, lighting, colour palette, lens/medium, mood; style "${options.imageStyle || "cinematic photo"}", aspect ratio ${options.aspectRatio || "4:5"}; no logos, watermarks or real people`,
    );
    if (options.headlineText) {
      fields.push(`"headline": 2-7 words in ${language} to render as bold text on the image`);
    }
  }
  if (kind === "video") {
    const seconds = Math.min(120, Math.max(15, Number(options.durationSec) || 40));
    fields.push(
      `"script": what the presenter says, in ${language}, about ${Math.round(seconds * 2.4)} words (~${seconds} seconds): a hook in the first sentence, 2-4 crisp points, a friendly closing line. Plain spoken sentences only: no emojis, hashtags, stage directions, headings or bullet symbols`,
    );
    if (options.presenter === "generated") {
      fields.push(
        `"presenterPrompt": an English prompt for a photorealistic portrait of a fictional, friendly presenter who fits the topic: head and shoulders, looking straight at the camera, mouth closed, even soft lighting, clean background that suits the topic; not a real or famous person`,
      );
    }
  }
  lines.push(`Return a JSON object with exactly these fields:\n- ${fields.join("\n- ")}`);
  return lines.join("\n");
};

const normalizeContent = (kind, raw, options) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The AI reply was not an object");
  const caption = String(raw.caption || "").trim();
  if (caption.length < 20) throw new Error("The AI reply had no usable caption");
  const script = String(raw.script || "").trim();
  if (kind === "video" && script.length < 40) throw new Error("The AI reply had no usable video script");
  const imagePrompt = String(raw.imagePrompt || "").trim();
  if (kind === "image" && imagePrompt.length < 20) throw new Error("The AI reply had no usable image prompt");
  return {
    title: String(raw.title || raw.hook || "Untitled").trim().slice(0, 180),
    hook: String(raw.hook || "").trim().slice(0, 300),
    caption: caption.slice(0, kind === "text" ? 3000 : 1500),
    hashtags: (Array.isArray(raw.hashtags) ? raw.hashtags : [])
      .map((tag) => String(tag).replace(/^#+/, "").replace(/\s+/g, "").trim())
      .filter(Boolean)
      .slice(0, Math.min(8, Math.max(0, Number(options.maxHashtags ?? 5)))),
    category: String(raw.category || "general").toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "").slice(0, 40) || "general",
    imagePrompt: imagePrompt.slice(0, 2000),
    headline: String(raw.headline || "").trim().slice(0, 80),
    script: script.replace(/[#*_`]/g, "").slice(0, 4800),
    presenterPrompt: String(raw.presenterPrompt || "").trim().slice(0, 1200),
  };
};

/** Runs one writer. Returns { text, writer, model }. */
const runWriter = async (writer, prompt, { maxTokens = 2000, temperature = 0.85 } = {}) => {
  const models = await resolveModels();
  if (writer === "claude") {
    const apiKey = await getStudioKey("claude");
    const result = await completeClaude({ apiKey, model: models.claude, system: SYSTEM, prompt, maxTokens, json: true });
    return { text: result.text, writer: "claude", model: result.model };
  }
  const apiKey = await getStudioKey("gemini");
  if (!apiKey) {
    const error = new Error("Gemini is not configured. Add a Gemini API key in AI Content Studio → Settings.");
    error.status = 400;
    throw error;
  }
  const { completeGemini } = require("../../controllers/aiCompleteController");
  const text = await completeGemini({
    apiKey,
    model: models.geminiText,
    system: SYSTEM,
    messages: [{ role: "user", content: prompt }],
    json: true,
    temperature,
    maxTokens,
    outputCap: maxTokens,
  });
  return { text, writer: "gemini", model: models.geminiText };
};

/** The writers to try, in order, for a requested writer. */
const writerOrder = async (requested) => {
  const wanted = WRITERS.includes(requested) ? requested : "auto";
  const hasClaude = Boolean(await getStudioKey("claude"));
  const hasGemini = Boolean(await getStudioKey("gemini"));
  const order = wanted === "gemini" ? ["gemini", "claude"] : wanted === "claude" ? ["claude", "gemini"] : hasClaude ? ["claude", "gemini"] : ["gemini", "claude"];
  // The requested writer is always tried (so its error is shown); the other only when configured
  return order.filter((writer, index) => index === 0 || (writer === "claude" ? hasClaude : hasGemini));
};

const withFallback = async (requested, prompt, parse, opts) => {
  const order = await writerOrder(requested);
  let lastError;
  for (const writer of order) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await runWriter(writer, prompt, opts);
        return { data: parse(result.text), writer: result.writer, model: result.model };
      } catch (error) {
        // A refusal is an answer: another writer is not asked to get around it
        if (error.refusal) throw error;
        lastError = error;
        // Configuration / auth problems will not fix themselves on a retry
        if (error.status && error.status < 500 && error.status !== 429 && !/JSON|usable|object/i.test(error.message)) break;
      }
    }
  }
  throw lastError || new Error("No AI writer is configured");
};

/** Writes the copy (and script / image prompt) for one item. */
const writeContent = async (kind, options) =>
  withFallback(options.writer, buildContentPrompt(kind, options), (text) => normalizeContent(kind, extractJson(text), options), {
    maxTokens: kind === "text" ? 2200 : 2600,
    temperature: 0.85,
  });

/** Caption + hashtags for a finished video (e.g. one made in the HeyGen web app). */
const buildVideoCaptionPrompt = ({ title, transcript, notes, ...options }) => {
  const language = languageOf(options);
  return [
    "Write the Connect post caption for a finished short video.",
    `Video title: ${String(title || "untitled").slice(0, 200)}`,
    transcript ? `What the presenter says (transcript): ${String(transcript).slice(0, 3000)}` : "No transcript is available; base the caption on the title and notes.",
    notes ? `Notes from the admin: ${String(notes).slice(0, 800)}` : "",
    `Language for the caption and hashtags: ${language}. Tone: ${options.tone || "engaging"}.`,
    "Do not claim anything the video does not say.",
    `Return a JSON object with exactly these fields:
- "title": internal title, max 8 words
- "hook": the first line that stops the scroll
- "caption": 80-500 characters, starts with the hook, makes people want to watch, may use a few emojis
- "hashtags": array of up to ${Math.min(8, Math.max(0, Number(options.maxHashtags ?? 5)))} short relevant hashtags without #
- "category": one lowercase word such as technology, lifestyle, education, business, health, motivation`,
  ]
    .filter(Boolean)
    .join("\n");
};

const writeVideoCaption = async (input) =>
  withFallback(input.writer, buildVideoCaptionPrompt(input), (text) => normalizeContent("caption", extractJson(text), input), {
    maxTokens: 1200,
    temperature: 0.75,
  });

/** Brainstorms post ideas: [{ title, idea, kind, format }]. */
const brainstormIdeas = async ({ writer, niche, language, count = 6 }) => {
  const total = Math.min(12, Math.max(3, Number(count) || 6));
  const prompt = `Brainstorm ${total} fresh, varied content ideas for Connect${niche ? ` about: ${String(niche).slice(0, 300)}` : ""}.
Mix formats (tips, did-you-know, myth vs fact, mini stories, challenges, lists, behind-the-scenes, humour) and media:
roughly half "image", a third "video" (short talking-presenter clip), the rest "text".
Write titles and ideas in ${language || "English"}.
Return a JSON array of objects: {"title": max 8 words, "idea": one or two sentences an editor can turn into the post, "kind": "image" | "video" | "text", "format": short label}.`;
  const parse = (text) => {
    const raw = extractJson(text, "[");
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.ideas) ? raw.ideas : [];
    const ideas = list
      .map((item) => ({
        title: String(item?.title || "").trim().slice(0, 120),
        idea: String(item?.idea || "").trim().slice(0, 600),
        kind: ["image", "video", "text"].includes(item?.kind) ? item.kind : "image",
        format: String(item?.format || "").trim().slice(0, 40),
      }))
      .filter((item) => item.title && item.idea);
    if (!ideas.length) throw new Error("The AI reply had no usable ideas");
    return ideas.slice(0, total);
  };
  return withFallback(writer, prompt, parse, { maxTokens: 2000, temperature: 0.95 });
};

module.exports = {
  writeContent,
  writeVideoCaption,
  brainstormIdeas,
  buildContentPrompt,
  buildVideoCaptionPrompt,
  normalizeContent,
  extractJson,
  writerOrder,
  WRITERS,
};
