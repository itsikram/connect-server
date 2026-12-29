// AI Content Studio: prompt building, parsing and the Claude / Gemini / HeyGen
// clients. Prisma and HTTP are stubbed, so no database or network is needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns");
const fs = require("node:fs");
const { Readable, Writable } = require("node:stream");

// ---- stubs (installed before the modules under test are loaded) ----
const stub = (request, exports) => {
  const resolved = require.resolve(request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const items = new Map();
const prisma = {
  aIStudioItem: {
    findUnique: async ({ where }) => items.get(where.id) || null,
    update: async ({ where, data }) => {
      items.set(where.id, { ...items.get(where.id), ...data });
      return items.get(where.id);
    },
  },
};
stub("../config/prisma", { prisma, connectMySQL: async () => true, isMySQLReady: () => true });
const saved = [];
stub("../utils/mediaStorage", {
  storeMedia: async ({ filePath, buffer, sourceUrl, mimeType, name }) => {
    const bytes = buffer || (filePath ? fs.readFileSync(filePath) : null);
    saved.push({ filePath, sourceUrl, mimeType, name, size: bytes?.length });
    return { secure_url: `https://media.example/${name}` };
  },
});
stub("../utils/generateThumbnail", async () => null);

let handler = async () => ({ status: 500, data: {} });
const calls = [];
const fakeAxios = (config) => {
  calls.push({ method: config.method, url: config.url, data: config.data, params: config.params });
  return handler(config);
};
fakeAxios.post = (url, data, config = {}) => fakeAxios({ ...config, method: "post", url, data });
fakeAxios.get = (url, config = {}) => fakeAxios({ ...config, method: "get", url });
fakeAxios.create = () => fakeAxios;
stub("axios", fakeAxios);

const reset = (fn) => {
  calls.length = 0;
  handler = fn;
};

const writer = require("./aiStudio/writer");
const { generateGeminiImage } = require("./aiStudio/geminiImage");
const heygen = require("./aiStudio/heygen");
const { completeClaude } = require("./aiStudio/claude");
const studio = require("./aiStudioService");

// ---- writer ----
test("content prompt asks for the right fields per kind and keeps the language", () => {
  const video = writer.buildContentPrompt("video", { idea: "sleep tips", language: "Bangla", presenter: "generated", durationSec: 30 });
  assert.match(video, /Bangla/);
  assert.match(video, /"script"/);
  assert.match(video, /"presenterPrompt"/);
  assert.doesNotMatch(video, /"imagePrompt"/);
  const image = writer.buildContentPrompt("image", { idea: "coffee", headlineText: true, imageStyle: "3D render" });
  assert.match(image, /"imagePrompt"/);
  assert.match(image, /"headline"/);
  assert.match(image, /3D render/);
});

test("extractJson tolerates code fences and surrounding prose", () => {
  assert.deepEqual(writer.extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(writer.extractJson('Here you go: {"a":2} hope it helps'), { a: 2 });
  assert.deepEqual(writer.extractJson('ideas: [{"t":1}]', "["), [{ t: 1 }]);
  assert.throws(() => writer.extractJson("no json here"));
});

test("normalizeContent validates and cleans the AI reply", () => {
  const out = writer.normalizeContent(
    "image",
    { title: "T", caption: "A caption that is long enough", hashtags: ["#One", "two words", ""], imagePrompt: "a detailed prompt for the image model", category: "Tech!" },
    { maxHashtags: 5 },
  );
  assert.deepEqual(out.hashtags, ["One", "twowords"]);
  assert.equal(out.category, "tech");
  assert.throws(() => writer.normalizeContent("video", { caption: "A caption that is long enough", script: "" }, {}), /script/);
  assert.throws(() => writer.normalizeContent("image", { caption: "A caption that is long enough" }, {}), /image prompt/);
});

// ---- service helpers ----
test("normalizeOptions clamps values and picks kind-specific defaults", () => {
  const video = studio.normalizeOptions({ kind: "video", aspectRatio: "21:9", variants: 9, durationSec: 999, writer: "x" });
  assert.equal(video.aspectRatio, "9:16");
  assert.equal(video.variants, 4);
  assert.equal(video.durationSec, 120);
  assert.equal(video.writer, "auto");
  const image = studio.normalizeOptions({ kind: "image", aspectRatio: "16:9", authorProfile: "not-an-id" });
  assert.equal(image.aspectRatio, "16:9");
  assert.equal(image.authorProfile, "");
  assert.equal(studio.normalizeOptions({ kind: "nope" }).kind, "image");
});

test("captionWithTags appends only hashtags the caption does not already have", () => {
  assert.equal(studio.captionWithTags({ caption: "Hello #one", hashtags: ["one", "two"] }), "Hello #one\n\n#two");
  assert.equal(studio.captionWithTags({ caption: "Hi", hashtags: [] }), "Hi");
});

test("image prompt carries the headline only when asked", () => {
  const withText = studio.imagePromptFor({ imagePrompt: "a cat", headline: "Big News" }, { imageStyle: "poster", headlineText: true });
  assert.match(withText, /Big News/);
  const noText = studio.imagePromptFor({ imagePrompt: "a cat", headline: "Big News" }, { imageStyle: "poster", headlineText: false });
  assert.doesNotMatch(noText, /Big News/);
  assert.match(noText, /No text/);
});

// ---- Gemini image ----
const imageReply = { status: 200, data: { candidates: [{ content: { parts: [{ text: "ok" }, { inlineData: { mimeType: "image/png", data: Buffer.from("png").toString("base64") } }] } }] } };

test("Gemini image returns decoded bytes and sends the aspect ratio", async () => {
  reset(async () => imageReply);
  const result = await generateGeminiImage({ apiKey: "k", model: "gemini-3.1-flash-image", prompt: "p", aspectRatio: "4:5" });
  assert.equal(result.buffer.toString(), "png");
  assert.equal(result.mimeType, "image/png");
  assert.equal(calls[0].data.generationConfig.imageConfig.aspectRatio, "4:5");
  assert.match(calls[0].url, /gemini-3\.1-flash-image:generateContent$/);
});

test("Gemini image falls back to the next model when one is retired", async () => {
  reset(async (config) => (config.url.includes("old-model") ? { status: 404, data: { error: { message: "model not found" } } } : imageReply));
  const result = await generateGeminiImage({ apiKey: "k", model: "old-model", prompt: "p", aspectRatio: "1:1" });
  assert.equal(result.model, "gemini-3.1-flash-image");
});

test("Gemini image retries without imageConfig when the model rejects it", async () => {
  reset(async (config) =>
    config.data.generationConfig.imageConfig ? { status: 400, data: { error: { message: "Invalid imageConfig aspect ratio" } } } : imageReply,
  );
  const result = await generateGeminiImage({ apiKey: "k", model: "m", prompt: "p", aspectRatio: "9:16" });
  assert.equal(result.buffer.toString(), "png");
  assert.equal(calls.length, 2);
});

test("Gemini image needs a key", async () => {
  await assert.rejects(() => generateGeminiImage({ apiKey: "", model: "m", prompt: "p" }), /not configured/);
});

// ---- HeyGen ----
test("HeyGen avatar video uses the v3 body", async () => {
  reset(async () => ({ status: 200, data: { data: { video_id: "vid1", status: "waiting" } } }));
  const job = await heygen.createVideo("key", { avatarId: "look1", script: "Hello there", voiceId: "voice1", aspectRatio: "9:16", captions: true });
  assert.deepEqual(job, { videoId: "vid1", api: "v3" });
  assert.match(calls[0].url, /\/v3\/videos$/);
  assert.equal(calls[0].data.type, "avatar");
  assert.equal(calls[0].data.avatar_id, "look1");
  assert.equal(calls[0].data.voice_id, "voice1");
  assert.deepEqual(calls[0].data.caption, { file_format: "srt", style: "default" });
});

test("HeyGen generated presenter is sent as a base64 image", async () => {
  reset(async () => ({ status: 200, data: { data: { video_id: "vid2" } } }));
  await heygen.createVideo("key", { image: { buffer: Buffer.from("img"), mimeType: "image/jpeg" }, script: "Hi", voiceId: "v" });
  assert.equal(calls[0].data.type, "image");
  assert.deepEqual(calls[0].data.image, { type: "base64", media_type: "image/jpeg", data: Buffer.from("img").toString("base64") });
});

test("HeyGen falls back to v2 when v3 is unavailable", async () => {
  reset(async (config) =>
    config.url.endsWith("/v3/videos") ? { status: 404, data: { error: { message: "Not found" } } } : { status: 200, data: { data: { video_id: "old1" } } },
  );
  const job = await heygen.createVideo("key", { avatarId: "a", script: "Hi", voiceId: "v", aspectRatio: "16:9" });
  assert.deepEqual(job, { videoId: "old1", api: "v2" });
  assert.deepEqual(calls[1].data.dimension, { width: 1280, height: 720 });
});

test("HeyGen status maps to processing / completed / failed", async () => {
  reset(async () => ({ status: 200, data: { data: { status: "waiting" } } }));
  assert.equal((await heygen.getVideo("key", "v")).status, "processing");
  reset(async () => ({ status: 200, data: { data: { status: "completed", video_url: "https://x/v.mp4", thumbnail_url: "https://x/t.jpg", duration: 31.5 } } }));
  const done = await heygen.getVideo("key", "v");
  assert.equal(done.status, "completed");
  assert.equal(done.videoUrl, "https://x/v.mp4");
  assert.equal(done.duration, 31.5);
  reset(async () => ({ status: 200, data: { data: { status: "failed", failure_message: "Avatar rendering timed out" } } }));
  const failed = await heygen.getVideo("key", "v");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /timed out/);
});

test("HeyGen requires a voice", async () => {
  await assert.rejects(() => heygen.createVideo("key", { avatarId: "a", script: "Hi" }), /voice/);
});

// ---- Claude (its requests are tested in utils/claudeClient.test.js) ----
test("Claude needs a key", async () => {
  await assert.rejects(() => completeClaude({ apiKey: "", model: "m", prompt: "hi" }), /not configured/);
});

// ---- HeyGen import (plan-credit workflow) ----
test("parseHeygenLink accepts ids, HeyGen pages and direct https files only", () => {
  const id = "0123456789abcdef0123456789abcdef";
  assert.deepEqual(heygen.parseHeygenLink(id), { videoId: id });
  assert.deepEqual(heygen.parseHeygenLink(`https://app.heygen.com/videos/${id}`), { videoId: id });
  assert.deepEqual(heygen.parseHeygenLink(`https://app.heygen.com/share/${id}?sid=x`), { videoId: id });
  assert.deepEqual(heygen.parseHeygenLink("https://files.example.com/v/clip.mp4"), { directUrl: "https://files.example.com/v/clip.mp4" });
  assert.equal(heygen.parseHeygenLink("http://files.example.com/clip.mp4"), null);
  assert.equal(heygen.parseHeygenLink("https://127.0.0.1/clip.mp4"), null);
  assert.equal(heygen.parseHeygenLink("https://localhost/clip.mp4"), null);
  assert.equal(heygen.parseHeygenLink("not a link"), null);
});

/** The library item after importing the video behind `link`. */
const importFrom = async (link, answer) => {
  saved.length = 0;
  items.set("i1", { id: "i1", kind: "video", status: "awaiting", script: "Hi", caption: "Hello", options: {} });
  reset(async (config) => {
    // What a connection does first: look the name up.
    const lookup = config.httpsAgent?.options.lookup;
    if (lookup) {
      await new Promise((resolve, reject) =>
        lookup(new URL(config.url).hostname, {}, (error) => (error ? reject(error) : resolve())));
    }
    return answer();
  });
  await studio.attachVideo(items.get("i1"), { link });
  while (items.get("i1").status === "processing") await new Promise((resolve) => setTimeout(resolve, 5));
  return items.get("i1");
};
const video = (size, headers = {}) => ({
  status: 200,
  headers: { "content-type": "video/mp4", ...headers },
  data: Readable.from((function* bytes() {
    for (let left = size; left > 0; left -= 1024 * 1024) yield Buffer.alloc(Math.min(left, 1024 * 1024));
  })()),
});

test("a video link is copied over the disk, and nothing is left there", async (t) => {
  t.mock.method(dns, "lookup", (name, options, done) => done(null, [{ address: "93.184.216.34", family: 4 }]));
  const item = await importFrom("https://files.example.com/clip.mp4", () => video(3 * 1024 * 1024));
  assert.equal(item.status, "ready");
  assert.equal(item.videoUrl, "https://media.example/ai-studio-import.mp4");
  assert.equal(saved[0].size, 3 * 1024 * 1024);
  assert.equal(saved[0].sourceUrl, undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(saved[0].filePath), false);
});

test("a video link never reaches this server's own network, and has a size", async (t) => {
  let address = "10.0.0.5";
  t.mock.method(dns, "lookup", (name, options, done) => done(null, [{ address, family: 4 }]));
  const inside = await importFrom("https://intranet.example.com/clip.mp4", () => video(10));
  assert.equal(inside.status, "failed");
  assert.equal(saved.length, 0);

  address = "93.184.216.34";
  const huge = await importFrom("https://files.example.com/huge.mp4", () => video(10, { "content-length": String(600 * 1024 * 1024) }));
  assert.match(huge.error, /larger than 500 MB/);
  t.mock.method(fs, "createWriteStream", () => new Writable({ write: (chunk, encoding, done) => done() }));
  const endless = await importFrom("https://files.example.com/endless.mp4", () => video(501 * 1024 * 1024));
  assert.match(endless.error, /larger than 500 MB/);
  const page = await importFrom("https://files.example.com/page.mp4", () => video(10, { "content-type": "text/html" }));
  assert.match(page.error, /did not return a video/);
  assert.equal(saved.length, 0);
});

test("a picture service cannot send this server to its own network", async () => {
  const { download } = require("./socialPosts/pictures");
  reset(async () => ({ status: 200, headers: { "content-type": "image/png" }, data: Buffer.from("png") }));
  await assert.rejects(download("http://127.0.0.1:3306/a.png"), /cannot be used/);
  assert.equal(calls.length, 0);
  assert.equal((await download("https://93.184.216.34/a.png")).buffer.toString(), "png");
});

test("listVideos maps the HeyGen account videos", async () => {
  reset(async () => ({
    status: 200,
    data: { data: [{ id: "v1", title: "Hello", status: "completed", created_at: 1765000000, duration: 12.5, thumbnail_url: "https://t", captioned_video_url: "https://c" }], has_more: true, next_token: "n2" },
  }));
  const result = await heygen.listVideos("key", { title: "Hel" });
  assert.match(calls[0].url, /\/v3\/videos$/);
  assert.equal(calls[0].params.title, "Hel");
  assert.equal(result.nextToken, "n2");
  assert.deepEqual(result.videos[0], { id: "v1", title: "Hello", status: "completed", createdAt: new Date(1765000000000).toISOString(), duration: 12.5, thumbnailUrl: "https://t", hasCaptions: true });
});

test("subtitles become a plain transcript", () => {
  const srt = "1\n00:00:00,000 --> 00:00:02,000\nHello there\n\n2\n00:00:02,000 --> 00:00:04,000\nThree quick tips";
  assert.equal(studio.subtitlesToText(srt), "Hello there Three quick tips");
});

test("HeyGen-app presenter is accepted and needs no avatar", () => {
  const options = studio.normalizeOptions({ kind: "video", presenter: "heygen-app" });
  assert.equal(options.presenter, "heygen-app");
  assert.equal(studio.normalizeOptions({ kind: "video", presenter: "other" }).presenter, "avatar");
});

test("video caption prompt uses the transcript and language", () => {
  const prompt = writer.buildVideoCaptionPrompt({ title: "Deadlines", transcript: "break work into steps", language: "Bangla" });
  assert.match(prompt, /break work into steps/);
  assert.match(prompt, /Bangla/);
  assert.doesNotMatch(prompt, /"script"/);
});

test("every content pack brief is valid", () => {
  const { PACKS } = require("./aiStudio/contentPacks");
  for (const pack of PACKS) {
    assert.ok(pack.briefs.length >= 3, pack.id);
    for (const brief of pack.briefs) {
      const options = studio.normalizeOptions(brief);
      assert.equal(options.kind, brief.kind);
      assert.ok(options.idea.length > 40, brief.idea);
      if (brief.kind === "video") assert.equal(options.presenter, "heygen-app", "pack videos use plan credits");
    }
  }
});
