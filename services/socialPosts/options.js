// What an admin can choose for a generated post, with the words the writer and
// the picture maker get for each choice. The admin page builds its menus from
// `choices()`, so a new entry here shows up there by itself.
const { isValidId } = require("../../utils/db");

const WRITERS = {
  auto: "Automatic (Claude when it is set up)",
  claude: "Claude",
  gemini: "Gemini",
  openai: "ChatGPT",
  groq: "Groq",
  grok: "Grok",
};

const GOALS = {
  engage: { label: "Start a conversation", guide: "make people want to reply with their own experience" },
  educate: { label: "Teach something useful", guide: "leave the reader with something they can use today" },
  inspire: { label: "Inspire", guide: "give an honest, grounded lift without empty slogans" },
  promote: { label: "Promote a product or feature", guide: "show one clear benefit for the reader, then invite them to try it" },
  announce: { label: "Announce news", guide: "say what is new, why it matters to the reader and what to do next" },
  entertain: { label: "Entertain", guide: "be light and genuinely funny or surprising, never at someone's expense" },
};

const PLATFORMS = {
  connect: { label: "Connect", guide: "Connect, a friendly social network used mostly in Bangladesh: warm, everyday words" },
  facebook: { label: "Facebook", guide: "a Facebook page: the first line must stand on its own before 'See more', short paragraphs" },
  instagram: { label: "Instagram", guide: "Instagram: the picture carries the message, the caption adds the story behind it" },
  linkedin: { label: "LinkedIn", guide: "LinkedIn: a clear professional point of view with a concrete example, no emoji-heavy style" },
  x: { label: "X (Twitter)", guide: "X: at most 270 characters in total, one sharp idea" },
};

const LENGTHS = {
  short: { label: "Short", guide: "80 to 220 characters", min: 40, max: 400 },
  medium: { label: "Medium", guide: "300 to 650 characters in 2 to 4 short paragraphs", min: 120, max: 1000 },
  long: { label: "Long", guide: "800 to 1500 characters in short paragraphs, with a clear beginning, middle and end", min: 400, max: 2400 },
};

// `needs` lists the parts of the written content the design cannot do without.
const FORMATS = {
  poster: { label: "Headline poster", hint: "A photo with a bold headline", needs: ["headline"], photo: true },
  photo: { label: "Photo only", hint: "A photo without words on it", needs: [], photo: true },
  tips: { label: "Tips card", hint: "One picture with 3 to 5 points", needs: ["headline", "points"], photo: true },
  quote: { label: "Quote card", hint: "One strong line on a designed background", needs: ["quote"], photo: false },
  carousel: { label: "Swipe set", hint: "A cover, one picture for each point, and a closing picture", needs: ["headline", "points", "closing"], photo: true },
  text: { label: "Text only", hint: "No picture", needs: [], photo: false },
};

const ASPECT_RATIOS = {
  "4:5": { label: "Portrait 4:5", width: 1080, height: 1350 },
  "1:1": { label: "Square 1:1", width: 1080, height: 1080 },
  "16:9": { label: "Landscape 16:9", width: 1600, height: 900 },
  "9:16": { label: "Story 9:16", width: 1080, height: 1920 },
};

const THEMES = {
  ocean: { label: "Connect blue" },
  midnight: { label: "Midnight" },
  sunrise: { label: "Sunrise" },
  forest: { label: "Forest" },
  grape: { label: "Grape" },
  paper: { label: "Light paper" },
};

const IMAGE_SOURCES = {
  auto: "Automatic (best one that is set up)",
  gemini: "Gemini pictures",
  openai: "ChatGPT pictures",
  configured: "Own picture service (AI_IMAGE_GENERATION_URL)",
  free: "Free pictures (Pollinations: slow, small watermark)",
  design: "Design only, no AI photo",
};

const text = (value, max) => String(value ?? "").trim().slice(0, max);
const oneOf = (value, table, fallback) =>
  Object.prototype.hasOwnProperty.call(table, value) ? value : fallback;

/** The choices that make one post, from the admin's form or the automation settings. */
const normalizeBrief = (input = {}) => {
  const language = text(input.language || "English", 40);
  return {
    idea: text(input.idea, 2000),
    goal: oneOf(input.goal, GOALS, "engage"),
    platform: oneOf(input.platform, PLATFORMS, "connect"),
    length: oneOf(input.length, LENGTHS, "medium"),
    audience: text(input.audience, 200),
    tone: text(input.tone || "friendly", 60),
    language: /^custom$/i.test(language) ? text(input.customLanguage, 40) || "English" : language,
    instructions: text(input.instructions, 1500),
    callToAction: text(input.callToAction, 200),
    link: /^https?:\/\/\S+$/i.test(text(input.link, 500)) ? text(input.link, 500) : "",
    maxHashtags: Math.min(8, Math.max(0, Number.isFinite(Number(input.maxHashtags ?? 4)) ? Number(input.maxHashtags ?? 4) : 4)),
    writer: oneOf(input.writer, WRITERS, "auto"),
    model: text(input.model, 100),
    format: input.format === "auto" || !input.format ? "auto" : oneOf(input.format, FORMATS, "auto"),
    aspectRatio: oneOf(input.aspectRatio, ASPECT_RATIOS, "4:5"),
    theme: oneOf(input.theme, THEMES, "ocean"),
    imageSource: oneOf(input.imageSource, IMAGE_SOURCES, "auto"),
    imageStyle: text(input.imageStyle || "natural editorial photo", 120),
    brandName: text(input.brandName ?? "Connect", 40),
    showBrand: input.showBrand !== false,
    category: text(input.category, 60).toLowerCase(),
    authorProfile: isValidId(String(input.authorProfile || "")) ? String(input.authorProfile) : "",
  };
};

const labels = (table) =>
  Object.entries(table).map(([id, value]) => ({
    id,
    label: typeof value === "string" ? value : value.label,
    ...(value.hint ? { hint: value.hint } : {}),
  }));

const choices = () => ({
  writers: labels(WRITERS),
  goals: labels(GOALS),
  platforms: labels(PLATFORMS),
  lengths: labels(LENGTHS),
  formats: labels(FORMATS),
  aspectRatios: labels(ASPECT_RATIOS),
  themes: labels(THEMES),
  imageSources: labels(IMAGE_SOURCES),
});

module.exports = {
  WRITERS,
  GOALS,
  PLATFORMS,
  LENGTHS,
  FORMATS,
  ASPECT_RATIOS,
  THEMES,
  IMAGE_SOURCES,
  normalizeBrief,
  choices,
};
