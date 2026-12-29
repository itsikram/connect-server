// The post generator from brief to feed post. The database, media storage and
// AI services are stand-ins; the pictures are really drawn.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const axios = require("axios");
const sharp = require("sharp");

process.env.AI_CALL_LOGGING = "false";
delete process.env.AI_IMAGE_GENERATION_URL;
process.env.FREE_PICTURE_GAP_MS = "20";

const stub = (file, exports) => {
  const filename = path.join(__dirname, "..", file);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

// ---- A small in-memory database ----
let ids = 0;
const copy = (value) => JSON.parse(JSON.stringify(value));
const matches = (row, where = {}) =>
  Object.entries(where).every(([field, rule]) => {
    const value = row[field];
    if (!rule || typeof rule !== "object" || rule instanceof Date) return value === rule;
    if ("in" in rule) return rule.in.includes(value);
    if ("not" in rule) return value !== rule.not;
    if ("gte" in rule) return value != null && new Date(value) >= rule.gte;
    if ("lt" in rule) return value != null && new Date(value) < rule.lt;
    if ("contains" in rule) return String(value).includes(rule.contains);
    return true;
  });
const table = (defaults = {}) => {
  const rows = [];
  const find = (where) => rows.filter((row) => matches(row, where));
  return {
    rows,
    create: async ({ data }) => {
      const row = { id: `row${(ids += 1)}`, createdAt: new Date(), updatedAt: new Date(), generatedAt: new Date(), ...defaults, ...copy(data) };
      rows.push(row);
      return { ...row, _id: row.id };
    },
    findUnique: async ({ where }) => (find(where)[0] ? { ...find(where)[0], _id: find(where)[0].id } : null),
    findMany: async ({ where } = {}) => find(where).map((row) => ({ ...row, _id: row.id })),
    update: async ({ where, data }) => ({ ...Object.assign(find(where)[0], copy(data), { updatedAt: new Date() }) }),
    updateMany: async ({ where, data }) => ({ count: find(where).map((row) => Object.assign(row, copy(data))).length }),
    deleteMany: async ({ where }) => {
      const gone = find(where);
      gone.forEach((row) => rows.splice(rows.indexOf(row), 1));
      return { count: gone.length };
    },
  };
};
const db = {
  aIGeneratedPost: table({ post: null, scheduledFor: null, error: null }),
  post: table(),
  profile: table(),
  userInterestProfile: table(),
  aIAutoPostConfig: {
    row: null,
    findUnique: async () => db.aIAutoPostConfig.row,
    upsert: async ({ create, update }) => (db.aIAutoPostConfig.row = db.aIAutoPostConfig.row ? { ...db.aIAutoPostConfig.row, ...update } : create),
  },
};
stub("utils/db.js", {
  prisma: db,
  isValidId: (id) => /^[a-z0-9]{3,32}$/i.test(String(id)),
  jsonArray: (value) => (Array.isArray(value) ? value : []),
  jsonObject: (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}),
});
stub("utils/connectOfficialAccount.js", { ensureOfficialAccount: async () => ({ id: "official" }) });
let style = {};
stub("utils/aiStudioStore.js", {
  loadPostStyle: async () => style,
  savePostStyle: async (value) => { style = value; },
  getStudioKey: async (name) => (name === "gemini" ? keys.gemini : ""),
  resolveModels: async () => ({ geminiImage: "gemini-3.1-flash-image" }),
});
stub("services/aiStudioService.js", { rememberBase: () => "https://api.example.com" });
const files = new Map();
stub("utils/mediaStorage.js", {
  storeMedia: async ({ buffer, name, baseUrl }) => {
    const url = `${baseUrl}/api/media/${files.size}/${name}`;
    files.set(url, buffer);
    return { secure_url: url };
  },
});
const keys = { claude: "c1", gemini: "g1" };
stub("utils/aiSettingsStore.js", {
  getProviderKey: async (name) => keys[name] || "",
  isProviderEnabled: async () => true,
  publicAiStatus: async () => ({ configured: { claude: true, gemini: true }, enabled: {}, models: { claude: "claude-opus-5-6" } }),
});
const asked = [];
let write;
stub("controllers/aiCompleteController.js", {
  completeForFeature: async (request) => {
    asked.push(request);
    return { text: JSON.stringify(await write(request)), provider: "claude", model: "claude-opus-5-6" };
  },
});

const posts = require("./aiAutoPostService");
const { normalizeBrief } = require("./socialPosts/options");
const { normalizePost } = require("./socialPosts/writer");
const { renderPost } = require("./socialPosts/designer");

const draft = (extra = {}) => ({
  topic: "Calm mornings",
  category: "Lifestyle",
  format: "poster",
  caption: "The first ten minutes decide the next ten hours. Put the phone in another room tonight.",
  hashtags: ["#Morning", "slow living", "morning"],
  altText: "A glass of water next to a bed.",
  eyebrow: "Daily habits",
  headline: "Win the first ten minutes",
  subline: "One small change tonight",
  quote: "",
  points: [],
  closing: "",
  imagePrompt: "A glass of water on a wooden table in morning light",
  ...extra,
});
const points = [
  { title: "Water first", text: "A glass by the bed." },
  { title: "Open the window", text: "Two minutes of light." },
  { title: "One small win", text: "Make the bed." },
];

let photo;
const imageCalls = [];
const real = { post: axios.post, get: axios.get };
test.before(async () => {
  photo = await sharp({ create: { width: 400, height: 500, channels: 3, background: "#e8a33d" } }).png().toBuffer();
});
test.beforeEach(() => {
  asked.length = 0;
  imageCalls.length = 0;
  Object.values(db).forEach((entry) => entry.rows && (entry.rows.length = 0));
  db.aIAutoPostConfig.row = null;
  style = {};
  write = async () => ({ posts: [draft()] });
  axios.post = async (url, body) => {
    imageCalls.push({ url, body });
    return { status: 200, data: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: photo.toString("base64") } }] } }] } };
  };
  axios.get = async (url) => {
    if (!files.has(url)) return { status: 500, headers: {}, data: "" };
    return { status: 200, headers: { "content-type": "image/jpeg" }, data: files.get(url) };
  };
});
test.after(() => Object.assign(axios, real));

const finished = async (id) => {
  for (let wait = 0; wait < 400; wait += 1) {
    const item = await posts.findPost(id);
    if (item.status !== "generating") return item;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The post never finished");
};
const size = async (url) => {
  const { width, height, format } = await sharp(files.get(url)).metadata();
  return `${width}x${height} ${format}`;
};

test("a brief becomes a draft with a caption and a designed picture", async () => {
  const [row] = await posts.startPosts({ brief: { idea: "Calm mornings", goal: "educate", language: "Bangla", audience: "students", aspectRatio: "4:5", format: "poster" } });
  assert.equal(row.status, "generating");
  const item = await finished(row.id);
  assert.equal(item.status, "draft", item.error);
  assert.deepEqual(item.hashtags, ["morning", "slowliving"]);
  assert.equal(item.provider, "claude");
  assert.equal(item.author, "official");
  assert.equal(item.imageSource, "gemini");
  assert.equal(item.images.length, 1);
  assert.equal(item.imageUrl, item.images[0]);
  assert.equal(await size(item.images[0]), "1080x1350 jpeg");
  assert.equal(imageCalls[0].body.generationConfig.imageConfig.aspectRatio, "4:5");
  assert.match(imageCalls[0].body.contents[0].parts[0].text, /no text/i);
  const [{ provider, messages, schema }] = asked;
  assert.equal(provider, "claude", "automatic means Claude once it is set up");
  assert.match(messages[0].content, /Bangla/);
  assert.match(messages[0].content, /students/);
  assert.equal(schema.properties.posts.type, "array");
});

test("three versions come from one request", async () => {
  write = async () => ({ posts: [draft(), draft({ topic: "B" }), draft({ topic: "C", format: "quote", quote: "One hour that is really yours." })] });
  const rows = await posts.startPosts({ brief: { idea: "x" }, count: 3 });
  const items = await Promise.all(rows.map((row) => finished(row.id)));
  assert.deepEqual(items.map((item) => item.topic), ["Calm mornings", "B", "C"]);
  assert.equal(asked.length, 1);
  assert.equal(imageCalls.length, 2, "a quote card needs no photo");
});

test("a swipe set is published as one post with all pictures, once", async () => {
  write = async () => ({ posts: [draft({ format: "carousel", points, closing: "Which one first?" })] });
  const [row] = await posts.startPosts({ brief: { idea: "x", aspectRatio: "1:1" } });
  const item = await finished(row.id);
  assert.equal(item.images.length, 5);
  assert.equal(await size(item.images[4]), "1080x1080 jpeg");
  await Promise.all([posts.publishPost(item.id), posts.publishPost(item.id)]);
  assert.equal(db.post.rows.length, 1);
  const [post] = db.post.rows;
  assert.equal(post.photos, item.images[0]);
  assert.deepEqual(post.gallery, item.images.slice(1));
  assert.match(post.caption, /#morning/);
  assert.equal(post.type, "image");

  await posts.updatePost(item.id, { caption: "A new caption that is long enough.", hashtags: [] });
  assert.equal(db.post.rows[0].caption, "A new caption that is long enough.");
  await posts.deletePost(item.id);
  assert.equal(db.post.rows.length, 0);
});

test("new words on the picture are drawn again on the same photo", async () => {
  const [row] = await posts.startPosts({ brief: { idea: "x", format: "poster" } });
  const before = await finished(row.id);
  const after = await posts.updatePost(before.id, { design: { headline: "Better headline 🎉 *now*" }, look: { theme: "paper", aspectRatio: "16:9" } });
  assert.equal(after.design.headline, "Better headline now");
  assert.equal(after.brief.theme, "paper");
  assert.equal(await size(after.images[0]), "1600x900 jpeg");
  assert.notEqual(after.images[0], before.images[0]);
  assert.equal(after.photoUrl, before.photoUrl);
  assert.equal(imageCalls.length, 1, "no second AI photo");
});

test("only the words or only the picture can be made again", async () => {
  const [row] = await posts.startPosts({ brief: { idea: "x", format: "poster" } });
  const first = await finished(row.id);
  write = async () => ({ posts: [draft({ caption: "A shorter and clearer caption than before.", headline: "Phone out, calm in" })] });
  await posts.regeneratePost(first.id, { part: "text", change: "make it shorter" });
  const words = await finished(first.id);
  assert.equal(words.caption, "A shorter and clearer caption than before.");
  assert.equal(words.photoUrl, first.photoUrl);
  assert.match(asked[1].messages[0].content, /make it shorter/);
  assert.match(asked[1].messages[0].content, /next ten hours/, "the writer sees the current version");
  assert.equal(imageCalls.length, 1);

  await posts.regeneratePost(first.id, { part: "picture", change: "a person outside" });
  const picture = await finished(first.id);
  assert.equal(picture.caption, words.caption);
  assert.notEqual(picture.photoUrl, words.photoUrl);
  assert.equal(asked.length, 2);
  assert.match(imageCalls[1].body.contents[0].parts[0].text, /a person outside/);
});

test("a failed rewrite leaves the post as it was", async () => {
  const [row] = await posts.startPosts({ brief: { idea: "x", format: "poster" } });
  const before = await finished(row.id);
  write = async () => { throw new Error("Claude: overloaded"); };
  await posts.regeneratePost(before.id, { part: "all" });
  const after = await finished(before.id);
  assert.deepEqual([after.status, after.caption, after.images], ["draft", before.caption, before.images]);
  assert.match(after.error, /overloaded/);
});

test("remaking a published post makes a new draft and keeps the post online", async () => {
  const [row] = await posts.startPosts({ brief: { idea: "x", format: "poster" } });
  await finished(row.id);
  await posts.publishPost(row.id);
  const next = await posts.regeneratePost(row.id, { part: "text" });
  assert.notEqual(next.id, row.id);
  const version = await finished(next.id);
  assert.equal(version.status, "draft");
  assert.equal(version.post, null);
  assert.equal((await posts.findPost(row.id)).status, "published");
  assert.equal(db.post.rows.length, 1);
});

test("without any photo the post still gets a designed picture and a note", async () => {
  axios.post = async () => ({ status: 429, data: { error: { message: "quota" } } });
  const [row] = await posts.startPosts({ brief: { idea: "x", format: "photo" } });
  const item = await finished(row.id);
  assert.equal(item.status, "draft");
  assert.equal(item.design.format, "poster");
  assert.equal(item.images.length, 1);
  assert.match(item.imageError, /No photo/);
});

test("a failed post says why and can be tried again", async () => {
  write = async () => { throw Object.assign(new Error("No AI service is set up"), { status: 503 }); };
  const [row] = await posts.startPosts({ brief: { idea: "x" } });
  const failed = await finished(row.id);
  assert.deepEqual([failed.status, failed.error], ["failed", "No AI service is set up"]);
  await assert.rejects(posts.publishPost(row.id), { status: 400 });
  write = async () => ({ posts: [draft()] });
  await posts.regeneratePost(row.id);
  assert.equal((await finished(row.id)).status, "draft");
});

test("scheduled posts follow the settings and skip repeated topics", async () => {
  db.userInterestProfile.rows.push({ categories: { food: 5, travel: 1 } }, { categories: { food: 3 } });
  await db.aIGeneratedPost.create({ data: { status: "published", topic: "Calm mornings", caption: "Old", hashtags: [] } });
  const config = await posts.saveConfig(
    { categories: ["health"], excludedTopics: "politics", provider: "claude", autoPublish: true, includeHashtags: false, imageProvider: "design", style: { goal: "educate", theme: "forest", format: "poster" } },
    "admin1",
  );
  assert.equal(config.style.theme, "forest");
  assert.equal(db.aIAutoPostConfig.row.style, undefined, "the database has no such column");
  assert.equal((await posts.getConfig()).style.goal, "educate");
  let turn = 0;
  write = async () => ({ posts: [draft({ topic: (turn += 1) === 1 ? "Calm mornings" : "Walking after lunch", caption: `Version ${turn} of a caption that is long enough.` })] });
  const at = new Date();
  const post = await posts.generateAutoPost({ scheduledFor: at });
  assert.equal(post.topic, "Walking after lunch");
  assert.equal(post.status, "published");
  assert.equal(post.category, "health");
  assert.deepEqual(post.hashtags, []);
  assert.equal(new Date(post.scheduledFor).getTime(), at.getTime());
  assert.equal(imageCalls.length, 0);
  assert.match(asked[0].messages[0].content, /politics/);
  assert.match(asked[0].messages[0].content, /food, travel/);
  assert.match(asked[1].messages[0].content, /choose something else: Calm mornings/);
});

test("settings saved by the old admin page keep working", () => {
  const config = posts.normalizeConfig({ provider: "gemini", imageProvider: "configured", schedule: ["09:00", "25:00"], maxHashtags: 99 });
  assert.deepEqual([config.provider, config.imageProvider, config.schedule, config.maxHashtags], ["gemini", "configured", ["09:00"], 8]);
  const old = posts.shapePost({ id: "a", status: "draft", imageUrl: "https://x/y.jpg", personalization: { categories: [] } });
  assert.deepEqual([old.images, old.design, old.brief], [["https://x/y.jpg"], null, null]);
});

test("a post cut off by a restart is shown as failed", async () => {
  await db.aIGeneratedPost.create({ data: { status: "generating", topic: "x", caption: "", updatedAt: new Date(0) } });
  const [item] = await posts.listPosts();
  assert.equal(item.status, "failed");
});

test("the writer's answer is cleaned up", () => {
  const brief = normalizeBrief({ idea: "x", link: "https://connect-bd.online", maxHashtags: 1 });
  const post = normalizePost(draft({ format: "tips", caption: "A caption that is long enough.\n\n#one #two", points: [{ title: "Only one", text: "" }] }), brief);
  assert.equal(post.caption, "A caption that is long enough.\n\nhttps://connect-bd.online");
  assert.equal(post.hashtags.length, 1);
  assert.equal(post.format, "poster", "one point is no list");
  assert.throws(() => normalizePost({ caption: "short" }, brief));
});

test("letters the font lacks are never drawn as boxes", async () => {
  const brief = normalizeBrief({});
  const post = { ...draft({ headline: "सुबह की शुरुआत" }), points: [] };
  const { pictures, warning } = await renderPost(post, brief, photo);
  assert.equal(pictures.length, 1);
  assert.match(warning, /Bangla and Latin/);
  assert.equal((await renderPost({ ...draft({ headline: "দিনের শুরু, ১০ মিনিট।" }) }, brief, photo)).warning, "");
});

test("ideas come from the same writer", async () => {
  write = async () => ({ ideas: [" One idea ", "", "Two"] });
  assert.deepEqual(await posts.getIdeas({ language: "Bangla" }), ["One idea", "Two"]);
  assert.match(asked[0].messages[0].content, /in Bangla/);
});

test("the free picture service is asked one picture at a time and again after its limit", async () => {
  const { makePhoto } = require("./socialPosts/pictures");
  keys.gemini = "";
  const answers = [402, 200, 200];
  let open = 0;
  axios.get = async () => {
    open += 1;
    assert.equal(open, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    open -= 1;
    const status = answers.shift();
    return { status, headers: { "content-type": status === 200 ? "image/jpeg" : "application/json" }, data: photo };
  };
  const made = await Promise.all([1, 2].map(() => makePhoto({ prompt: "x", aspectRatio: "1:1" })));
  keys.gemini = "g1";
  assert.deepEqual(made.map(({ provider }) => provider), ["free", "free"]);
  assert.equal(answers.length, 0);
});
