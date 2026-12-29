// Free content (Pexels, Pixabay, NASA). The database, web and AI are stand-ins.
process.env.FREE_CAPTION_GAP_MS = "1";
process.env.FREE_CAPTION_BUSY_MS = "5";
const test = require("node:test");
const assert = require("node:assert/strict");

const stub = (request, exports) => {
  const resolved = require.resolve(request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const rows = [];
const settingsRow = { singletonKey: "default", defaults: { tone: "calm", postStyle: { theme: "dark" } } };
const matches = (row, where = {}) => Object.entries(where).every(([field, rule]) => {
  if (rule && typeof rule === "object") return "in" in rule ? rule.in.includes(row[field]) : "not" in rule ? row[field] !== rule.not : true;
  return row[field] === rule;
});
const watches = [];
const prisma = {
  $executeRawUnsafe: async () => 0,
  aIStudioSettings: {
    upsert: async ({ update }) => Object.assign(settingsRow, update),
    update: async ({ data }) => Object.assign(settingsRow, data),
  },
  aIStudioItem: {
    create: async ({ data }) => (rows.push({ id: `row${String(rows.length).padStart(10, "0")}`, createdAt: new Date(rows.length), ...data }), { ...rows.at(-1) }),
    findUnique: async ({ where }) => ({ ...rows.find((row) => row.id === where.id) }),
    findFirst: async ({ where }) => rows.find((row) => matches(row, where)) || null,
    findMany: async ({ where }) => rows.filter((row) => matches(row, where)),
    count: async ({ where }) => rows.filter((row) => matches(row, where)).length,
    update: async ({ where, data }) => Object.assign(rows.find((row) => row.id === where.id), data),
    updateMany: async ({ where, data }) => {
      const found = rows.filter((row) => matches(row, where));
      found.forEach((row) => Object.assign(row, data));
      return { count: found.length };
    },
  },
  watch: { create: async ({ data }) => (watches.push(data), { id: `watch${watches.length}` }) },
  profile: { findUnique: async () => null },
};
stub("../config/prisma", { prisma, connectMySQL: async () => true, isMySQLReady: () => true });
stub("../utils/mediaStorage", { storeMedia: async ({ name }) => ({ secure_url: `https://media.example/${name}` }) });
stub("../utils/publicFetch", {
  publicGet: async (url) => ({ status: 200, headers: { "content-type": /mp4/.test(url) ? "video/mp4" : "image/jpeg" }, data: require("node:stream").Readable.from([Buffer.from("bytes")]) }),
});
stub("../utils/generateThumbnail", async () => null);
stub("../utils/connectOfficialAccount", { ensureOfficialAccount: async () => ({ id: "official" }) });
stub("./contentCategorizationQueue", { enqueueCategorization: () => {} });
let ai = async () => ({ text: JSON.stringify({ line: "সমুদ্রের ধারে সকাল। #sea", question: "সমুদ্র দেখেছেন?", hashtags: ["#সমুদ্র"], category: "nature" }), provider: "groq", model: "m" });
stub("../controllers/aiCompleteController", { completeForFeature: (request) => ai(request) });

let web = async () => ({ status: 500 });
const calls = [];
const axios = { get: async (url, config = {}) => (calls.push({ url, ...config }), web(url, config)), head: async (url) => ({ status: 200, headers: { "content-length": /orig/.test(url) ? "900000000" : "5000000" } }) };
stub("axios", axios);
stub("../utils/aiSettingsStore", { getProviderKey: async () => "", loadAiSettings: async () => ({ models: {} }), providerForFeature: async () => "groq" });

const sources = require("./freeContent/sources");
const schedule = require("./freeContent/schedule");
const free = require("./freeContent");
const store = require("../utils/aiStudioStore");
const settle = async (done) => {
  for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

const PEXELS_KEY = "pexels-test-key-123";
const PIXABAY_KEY = "pixabay-test-key-456";
const pexelsVideo = {
  id: 77, width: 1080, height: 1920, duration: 12, url: "https://www.pexels.com/video/waves-on-a-beach-77/", image: "https://images.pexels.com/77.jpeg", user: { name: "Ana" },
  video_files: [
    { file_type: "video/mp4", width: 2160, height: 3840, link: "https://videos.pexels.com/4k.mp4" },
    { file_type: "video/mp4", width: 720, height: 1280, link: "https://videos.pexels.com/hd.mp4" },
    { file_type: "video/mp4", width: 360, height: 640, link: "https://videos.pexels.com/sd.mp4" },
  ],
};

test("saving keys and times keeps the studio's other settings, and shows no key", async () => {
  const shown = await free.saveSettings({ keys: { pexels: PEXELS_KEY, pixabay: PIXABAY_KEY }, schedule: { enabled: true, postsPerDay: 2, startHour: 9, endHour: 21 } });
  assert.equal(settingsRow.defaults.tone, "calm");
  assert.deepEqual(settingsRow.defaults.postStyle, { theme: "dark" });
  assert.ok(!JSON.stringify(shown).includes(PEXELS_KEY));
  assert.ok(!JSON.stringify(await store.toAdminSettings()).includes(PIXABAY_KEY));
  await store.saveStudioSettings({ defaults: { tone: "bold" } });
  await store.savePostStyle({ theme: "light" });
  assert.equal((await store.loadFreeContent()).keys.pexels, PEXELS_KEY);
  await free.saveSettings({ schedule: { postsPerDay: 3 } });
  assert.equal((await store.loadFreeContent()).keys.pixabay, PIXABAY_KEY);
  assert.equal(settingsRow.defaults.postStyle.theme, "light");
  await assert.rejects(free.saveSettings({ keys: { pexels: "not a key!" } }), /does not look like/);
});

test("a video is taken at about 720p, credited, and remembered for a day", async () => {
  web = async () => ({ status: 200, data: { videos: [pexelsVideo], next_page: "x" } });
  calls.length = 0;
  const first = await sources.search({ source: "pexels", kind: "video", q: "beach", key: PEXELS_KEY });
  await sources.search({ source: "pexels", kind: "video", q: "beach", key: PEXELS_KEY });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, PEXELS_KEY);
  assert.equal(first.items[0].fileUrl, "https://videos.pexels.com/hd.mp4");
  assert.equal(first.items[0].title, "waves on a beach");
  assert.match(sources.creditFor(first.items[0]), /Ana \/ Pexels\nhttps:\/\/www\.pexels\.com/);
});

test("errors never carry the key", async () => {
  for (const status of [400, 401, 429, 500]) {
    web = async () => ({ status, data: "[ERROR 400] Invalid or missing API key" });
    await assert.rejects(sources.search({ source: "pixabay", kind: "image", q: `x${status}`, key: PIXABAY_KEY }), (error) => !error.message.includes(PIXABAY_KEY) && error.status >= 400);
  }
  web = async () => { throw new Error(`failed ?key=${PIXABAY_KEY}`); };
  await assert.rejects(sources.search({ source: "pixabay", kind: "image", q: "y", key: PIXABAY_KEY }), (error) => !error.message.includes(PIXABAY_KEY));
  await assert.rejects(sources.search({ source: "pixabay", kind: "image", q: "y" }), /Add your free Pixabay API key/);
});

test("NASA: other people's work is left out, and a huge video file is passed over", async () => {
  const entry = (nasa_id, extra = {}, media_type = "image") => ({
    href: `https://images-assets.nasa.gov/${nasa_id}/collection.json`,
    data: [{ nasa_id, title: "Mars", description: "The red planet", media_type, ...extra }],
    links: [{ href: `http://images-assets.nasa.gov/${nasa_id}/a b~medium.jpg`, size: 5 }, { href: `http://images-assets.nasa.gov/${nasa_id}/a b~small.jpg` }],
  });
  web = async () => ({ status: 200, data: { collection: { items: [entry("A"), entry("B", { description: "© Someone Else" }), entry("C", { photographer: "Jane Doe" }), entry("D", { secondary_creator: "NASA/JPL" })] } } });
  const { items } = await sources.search({ source: "nasa", kind: "image", q: "mars" });
  assert.deepEqual(items.map((item) => item.id), ["A", "D"]);
  assert.equal(items[0].fileUrl, "https://images-assets.nasa.gov/A/a%20b~medium.jpg");
  web = async (url) => ({ status: 200, data: /collection\.json/.test(url) ? ["http://images-assets.nasa.gov/V/V~orig.mp4", "http://images-assets.nasa.gov/V/V~small.mp4"] : { collection: { items: [entry("V", {}, "video")] } } });
  assert.equal((await sources.find({ source: "nasa", kind: "video", id: "V" })).fileUrl, "https://images-assets.nasa.gov/V/V~small.mp4");
  await assert.rejects(sources.find({ source: "nasa", kind: "video", id: "../x" }), /Unknown item/);
});

test("import copies the file, writes the caption with credit, and takes nothing twice", async () => {
  web = async (url) => ({ status: 200, data: /search/.test(url) ? { videos: [pexelsVideo] } : pexelsVideo });
  const wanted = { source: "pexels", kind: "video", id: "77", title: "waves" };
  const first = await free.importItems({ items: [wanted], schedule: true });
  assert.equal(first.items.length, 1);
  await settle(() => rows[0].status !== "generating");
  assert.equal(rows[0].status, "scheduled", rows[0].error);
  assert.equal(rows[0].videoUrl, "https://media.example/pexels.mp4");
  assert.match(rows[0].caption, /^সমুদ্রের ধারে সকাল।\r?\nসমুদ্র দেখেছেন\?\n\n🎥 Ana \/ Pexels/);
  assert.ok(rows[0].createdBy.length <= 32);
  assert.equal((await free.importItems({ items: [wanted] })).skipped, 1);
  sources.clearCache();
  assert.equal((await free.search({ source: "pexels", kind: "video", q: "beach" })).items[0].added, true);
});

test("without a working AI an approved item waits for the admin", async () => {
  const working = ai;
  ai = async () => { throw new Error("no credit"); };
  web = async () => ({ status: 200, data: { ...pexelsVideo, id: 78 } });
  await free.importItems({ items: [{ source: "pexels", kind: "video", id: "78" }], schedule: true });
  await settle(() => rows[1].status !== "generating");
  ai = working;
  assert.equal(rows[1].status, "ready");
  assert.match(rows[1].error, /Edit it before/);
});

test("captions wait out a busy AI, one at a time", async () => {
  const { writeCaption } = require("./freeContent/caption");
  const working = ai;
  let open = 0;
  let most = 0;
  let asked = 0;
  ai = async (request) => {
    open += 1;
    most = Math.max(most, open);
    asked += 1;
    const busy = asked === 1;
    await new Promise((resolve) => setTimeout(resolve, 3));
    open -= 1;
    if (busy) throw Object.assign(new Error("limit"), { status: 429 });
    assert.equal(request.model, "openai/gpt-oss-120b");
    return working(request);
  };
  const written = await Promise.all([1, 2, 3].map(() => writeCaption({ source: "nasa", kind: "image", title: "Moon" })));
  ai = working;
  assert.equal(most, 1);
  assert.equal(asked, 4);
  assert.ok(written.every((item) => !item.warning));
});

test("a failed import says why and may be tried again", async () => {
  web = async () => ({ status: 404 });
  sources.clearCache();
  await free.importItems({ items: [{ source: "pexels", kind: "video", id: "79" }] });
  await settle(() => rows[2].status !== "generating");
  assert.equal(rows[2].status, "failed");
  web = async () => ({ status: 200, data: { ...pexelsVideo, id: 79 } });
  assert.equal((await free.importItems({ items: [{ source: "pexels", kind: "video", id: "79" }] })).items.length, 1);
  await settle(() => rows[3].status !== "generating");
  assert.equal(rows[3].status, "ready");
});

const dhaka = (time) => Date.parse(`2026-12-30T${time}:00+06:00`);
test("posting times are spread over the day in Dhaka, without a burst after a pause", () => {
  const plan = schedule.normalizeSchedule({ enabled: true, postsPerDay: 2, startHour: 9, endHour: 21 });
  assert.deepEqual(schedule.slotsOfDay(plan, dhaka("00:30")), [dhaka("09:00"), dhaka("15:00")]);
  assert.equal(schedule.isDue(plan, null, dhaka("08:59")), false);
  assert.equal(schedule.isDue(plan, null, dhaka("09:00")), true);
  assert.equal(schedule.isDue(plan, dhaka("09:01"), dhaka("14:59")), false);
  assert.equal(schedule.isDue(plan, dhaka("09:01"), dhaka("16:00")), true);
  assert.equal(schedule.isDue(plan, dhaka("16:00"), dhaka("16:01")), false);
  assert.equal(schedule.isDue(plan, null, dhaka("21:00")), false);
  assert.equal(schedule.isDue({ ...plan, enabled: false }, null, dhaka("10:00")), false);
  assert.equal(schedule.normalizeSchedule({ startHour: 22, endHour: 5 }).endHour, 23);
});

test("only approved items are posted, one for each posting time", async () => {
  await free.saveSettings({ schedule: { enabled: true, postsPerDay: 2, startHour: 9, endHour: 21 } });
  assert.equal(await free.postDue(dhaka("08:00")), null);
  const posted = await free.postDue(dhaka("09:05"));
  assert.equal(posted.status, "published");
  assert.equal(watches.length, 1);
  assert.match(watches[0].caption, /Pexels/);
  assert.equal(await free.postDue(dhaka("09:06")), null);
  assert.equal(await free.postDue(dhaka("15:05")), null); // the rest was never approved
  const waiting = await free.setScheduled(rows[3], true);
  assert.equal(waiting.status, "scheduled");
  await free.postDue(dhaka("15:06"));
  assert.equal(watches.length, 2);
  await assert.rejects(free.setScheduled(rows[3], false), /not in line/);
});
