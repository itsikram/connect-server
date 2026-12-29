// Writes the words of generated posts: the caption, the short text that goes on
// the picture, the alt text and a brief for the photo.
const { completeForFeature } = require("../../controllers/aiCompleteController");
const { getProviderKey, isProviderEnabled } = require("../../utils/aiSettingsStore");
const { FORMATS, GOALS, LENGTHS, PLATFORMS, WRITERS } = require("./options");

const SYSTEM = `You are a senior social media editor. You write posts that a careful brand would publish without editing.

HOW YOU WRITE
- The first line earns the second: a concrete detail, a useful promise, a surprising but true fact or an honest question. Never "Did you know that", "In today's fast-paced world", "Let's dive in", "Unlock", "Game-changer" or similar worn phrases.
- One idea per post. Be specific: a real situation, a number only when it is common knowledge, an example the reader recognises.
- Sound like a person talking to one reader. Short sentences, plain words, active voice. No hype, no lecturing, no rows of exclamation marks.
- Use line breaks so it reads easily on a phone. At most three emoji, only where they help. No hashtags inside the caption: they go in their own field.
- End naturally: a question worth answering or one clear next step, whichever suits the goal.

WHAT YOU NEVER DO
- Invent statistics, studies, quotes, prices, dates, awards, customer stories or features. If the brief lacks a fact, write around it.
- Put words in a real person's mouth, or describe a real person's looks.
- Give medical, legal or financial promises. Use clickbait, engagement bait ("tag 5 friends") or anything hateful, sexual or unsafe.

TEXT ON THE PICTURE
- It is drawn exactly as you write it, large, in a design: keep it short, correctly spelled and free of emoji, hashtags and markdown.
- The headline says the point of the post in its own words; it does not repeat the first line of the caption.

PHOTO BRIEF (imagePrompt)
- Always in English, 40 to 90 words, for an image model: one clear subject doing something real, setting, camera angle and lens or medium, light, colour mood.
- People are ordinary, fictional and natural, and fit the audience's country. No text, letters, logos, watermarks, screens with readable content, or famous people.`;

const words = (description) => ({ type: "string", description });
const FIELDS = {
  topic: words("What the post is about, for the admin's list, at most 8 words"),
  category: words("One lowercase English word such as technology, lifestyle, education, health, food, travel, business, sports, motivation"),
  format: { type: "string", enum: Object.keys(FORMATS), description: "The design that fits the content" },
  caption: words("The finished post text, without hashtags"),
  hashtags: { type: "array", items: { type: "string" }, description: "Without #, specific to the topic, no spaces" },
  altText: words("One sentence that describes the picture for people who cannot see it"),
  eyebrow: words("A label above the headline, at most 3 words, or empty"),
  headline: words("At most 8 words"),
  subline: words("One supporting line under the headline, at most 14 words, or empty"),
  quote: words("For a quote card: one original line of at most 22 words, never attributed to anyone; otherwise empty"),
  points: {
    type: "array",
    description: "For a tips card or swipe set: 3 to 5 points; otherwise empty",
    items: {
      type: "object",
      properties: { title: words("At most 5 words"), text: words("One helpful sentence of at most 14 words") },
      required: ["title", "text"],
      additionalProperties: false,
    },
  },
  closing: words("For a swipe set: the last picture's line, at most 9 words; otherwise empty"),
  imagePrompt: words("The photo brief in English"),
};
const SCHEMA = {
  type: "object",
  properties: {
    posts: {
      type: "array",
      items: { type: "object", properties: FIELDS, required: Object.keys(FIELDS), additionalProperties: false },
    },
  },
  required: ["posts"],
  additionalProperties: false,
};

const formatLine = (format) => {
  if (format === "auto") {
    return `Design: choose what fits each post best: ${Object.entries(FORMATS)
      .filter(([id]) => id !== "text")
      .map(([id, { hint }]) => `${id} (${hint.toLowerCase()})`)
      .join(", ")}.`;
  }
  return `Design: ${format} (${FORMATS[format].hint.toLowerCase()}). Use this format for every post.`;
};

const buildPrompt = (brief, { count = 1, context = {}, previous = null, change = "" } = {}) => {
  const list = (items, max = 10) => (items || []).map((item) => String(item)).filter(Boolean).slice(0, max).join(", ");
  const lines = [
    count > 1
      ? `Write ${count} different posts from this brief. Each one takes its own angle (for example a tip, a small story, a question), not the same post in other words.`
      : "Write one post from this brief.",
    `Brief: ${brief.idea || "Choose a fresh topic that a broad audience cares about today and that has not been covered recently."}`,
    `Goal: ${GOALS[brief.goal].label}. The post should ${GOALS[brief.goal].guide}.`,
    `Written for ${PLATFORMS[brief.platform].guide}.`,
    `Caption length: ${brief.platform === "x" ? "at most 270 characters" : LENGTHS[brief.length].guide}.`,
    `Tone: ${brief.tone}.`,
    `Language: write the topic, caption, picture text, hashtags and alt text in ${brief.language}. Write it as a native speaker would, not as a translation. Only imagePrompt and category are in English.`,
    formatLine(brief.format),
    brief.maxHashtags ? `Hashtags: ${Math.min(3, brief.maxHashtags)} to ${brief.maxHashtags}.` : "Hashtags: none, return an empty list.",
    `Photo style: ${brief.imageStyle}.`,
  ];
  if (brief.audience) lines.push(`Audience: ${brief.audience}.`);
  if (brief.category) lines.push(`Category: ${brief.category}.`);
  if (brief.callToAction) lines.push(`Call to action to end with, in your own words: ${brief.callToAction}`);
  if (brief.link) lines.push(`Include this link once, exactly as written, at the end of the caption: ${brief.link}`);
  if (brief.instructions) lines.push(`Rules from the admin: ${brief.instructions}`);
  if (list(context.topics)) lines.push(`Topics to draw from: ${list(context.topics)}.`);
  if (list(context.keywords)) lines.push(`Keywords that may appear where they fit: ${list(context.keywords)}.`);
  if (list(context.themes)) lines.push(`Recurring themes of the page: ${list(context.themes)}.`);
  if (list(context.interests, 6)) lines.push(`What the audience has been interested in: ${list(context.interests, 6)}.`);
  if (list(context.excluded)) lines.push(`Never write about: ${list(context.excluded)}.`);
  if (context.recent?.length) {
    lines.push(`Already posted recently, so choose something else: ${context.recent.slice(0, 15).join(" | ")}.`);
  }
  if (previous) {
    lines.push(
      `This is the current version of the post: ${JSON.stringify(previous)}`,
      `Rewrite it${change ? ` with this change: ${change}` : ": keep the subject and find a stronger angle and opening"}. Keep what already works.`,
    );
  }
  return lines.join("\n");
};

const clean = (value, max) => {
  const text = String(value ?? "").replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), Math.floor(max * 0.7))).trim();
};
/** Words for the design: one line, no emoji, hashtags or markdown. */
const pictureText = (value, max) =>
  clean(
    String(value ?? "")
      .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}]/gu, "")
      .replace(/[*_`#]+/g, "")
      .replace(/\s+/g, " "),
    max,
  );
const cleanTag = (tag) => String(tag ?? "").replace(/[#\s.,!?:;'"“”‘’()]+/g, "").slice(0, 40);
/** Tags without #, each once whatever its capitals. */
const uniqueTags = (tags) => [...new Map(tags.map(cleanTag).filter(Boolean).map((tag) => [tag.toLowerCase(), tag])).values()];

/** One post as the rest of the generator uses it, or an error when it is unusable. */
const normalizePost = (raw, brief) => {
  if (!raw || typeof raw !== "object") throw new Error("The AI reply was not a post");
  const limit = LENGTHS[brief.length].max;
  let caption = clean(raw.caption, brief.platform === "x" ? 275 : limit);
  // Tags belong in their own field; a last line made of nothing else is dropped.
  caption = caption.replace(/(?:\n|^)\s*(?:#[^\s#]+\s*)+$/u, "").trim();
  if (caption.length < 20) throw new Error("The AI reply had no usable caption");
  if (brief.link && !caption.includes(brief.link)) caption = `${caption}\n\n${brief.link}`;
  const points = (Array.isArray(raw.points) ? raw.points : [])
    .map((point) => ({ title: pictureText(point?.title, 60), text: pictureText(point?.text, 140) }))
    .filter((point) => point.title || point.text)
    .slice(0, 5);
  const post = {
    topic: clean(raw.topic, 180) || pictureText(raw.headline, 180) || clean(caption, 80),
    category: brief.category || String(raw.category || "general").toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "").slice(0, 40) || "general",
    caption,
    hashtags: uniqueTags(Array.isArray(raw.hashtags) ? raw.hashtags : []).slice(0, brief.maxHashtags),
    altText: clean(raw.altText, 300),
    eyebrow: pictureText(raw.eyebrow, 40),
    headline: pictureText(raw.headline, 90),
    subline: pictureText(raw.subline, 140),
    quote: pictureText(raw.quote, 220).replace(/^["“”']+|["“”']+$/g, ""),
    points,
    closing: pictureText(raw.closing, 90),
    imagePrompt: clean(raw.imagePrompt, 1200),
  };
  return { ...post, format: fittingFormat(brief.format === "auto" ? raw.format : brief.format, post) };
};

const has = (post, part) => (part === "points" ? post.points.length >= 2 : Boolean(post[part]));
/** The wanted design, or the closest one the written content is enough for. */
const fittingFormat = (wanted, post) => {
  const format = FORMATS[wanted] ? wanted : "poster";
  // A quote card can do with the headline, a swipe set without a closing line.
  if (format === "quote" && !post.quote && post.headline) return "quote";
  if (format === "carousel" && has(post, "headline") && has(post, "points")) return "carousel";
  if (FORMATS[format].needs.every((part) => has(post, part))) return format;
  return post.headline ? "poster" : "photo";
};

/** "auto" prefers Claude for writing and leaves the rest to the default provider. */
const resolveWriter = async (writer) => {
  if (writer && writer !== "auto") return writer;
  return (await isProviderEnabled("claude")) && (await getProviderKey("claude")) ? "claude" : "default";
};

/**
 * Writes `count` posts for a brief: `{ posts, provider, model }`.
 * `previous` and `change` rewrite an existing post.
 */
const writePosts = async (brief, options = {}) => {
  const count = Math.min(3, Math.max(1, Number(options.count) || 1));
  const provider = await resolveWriter(brief.writer);
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await completeForFeature({
      feature: "captions",
      provider,
      model: brief.writer === "auto" ? "" : brief.model,
      system: SYSTEM,
      messages: [{ role: "user", content: buildPrompt(brief, { ...options, count }) }],
      schema: SCHEMA,
      effort: "medium",
      temperature: 0.8,
      maxTokens: 1500 + count * 1200,
      timeoutMs: 150000,
      signal: options.signal,
    });
    try {
      const parsed = JSON.parse(answer.text);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.posts) ? parsed.posts : [parsed];
      const posts = [];
      for (const raw of list.slice(0, count)) {
        try {
          posts.push(normalizePost(raw, brief));
        } catch (error) {
          lastError = error;
        }
      }
      if (posts.length) return { posts, provider: answer.provider, model: answer.model };
    } catch (error) {
      lastError = error instanceof SyntaxError ? new Error("The AI reply was not valid. Try again.") : error;
    }
  }
  throw lastError || new Error("The AI did not write a usable post");
};

const IDEAS_SCHEMA = {
  type: "object",
  properties: { ideas: { type: "array", items: { type: "string" } } },
  required: ["ideas"],
  additionalProperties: false,
};

/** Six short post ideas for the admin to start from. */
const suggestIdeas = async (brief, { recent = [] } = {}) => {
  const { text } = await completeForFeature({
    feature: "captions",
    provider: await resolveWriter(brief.writer),
    model: brief.writer === "auto" ? "" : brief.model,
    system: "You plan content for a social media page. Ideas are concrete enough to write from: a subject and an angle, not a category.",
    messages: [
      {
        role: "user",
        content: [
          "Suggest 6 different post ideas, each one sentence of at most 16 words, without numbering or emoji.",
          `Written for ${PLATFORMS[brief.platform].guide}. Goal: ${GOALS[brief.goal].label}.`,
          brief.idea ? `They are all about: ${brief.idea}` : "Mix everyday life, learning, work, health and friendship.",
          brief.audience ? `Audience: ${brief.audience}.` : "",
          recent.length ? `Not again: ${recent.slice(0, 12).join(" | ")}.` : "",
          `Write them in ${brief.language}.`,
        ].filter(Boolean).join("\n"),
      },
    ],
    schema: IDEAS_SCHEMA,
    effort: "low",
    temperature: 0.9,
    maxTokens: 700,
    timeoutMs: 45000,
  });
  const ideas = JSON.parse(text)?.ideas;
  return (Array.isArray(ideas) ? ideas : []).map((idea) => clean(idea, 200)).filter(Boolean).slice(0, 6);
};

module.exports = { SCHEMA, SYSTEM, WRITERS, buildPrompt, fittingFormat, normalizePost, pictureText, resolveWriter, suggestIdeas, uniqueTags, writePosts };
