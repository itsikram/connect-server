const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");
const axios = require("axios");
const express = require("express");
const sharp = require("sharp");

process.env.AI_CALL_LOGGING = "false";

const stub = (file, exports) => {
  const id = path.join(__dirname, "..", file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
// The live situation: Groq is chosen and works, the others have no credit.
const settings = {
  defaultProvider: "groq",
  enabled: {},
  models: { gemini: "gemini-3.8-flash", groq: "openai/gpt-oss-20b", openai: "gpt-4o-mini" },
  keys: { groq: "q1" },
};
stub("utils/aiSettingsStore.js", {
  getProviderKey: async (provider) => settings.keys[provider] || "",
  isProviderEnabled: async () => true,
  providerForFeature: async () => settings.defaultProvider,
  publicAiStatus: async () => ({
    ...settings,
    configured: Object.fromEntries(Object.entries(settings.keys).map(([name, key]) => [name, Boolean(key)])),
  }),
});
let profileId = "u1";
stub("middlewares/isAuth.js", (req, res, next) => {
  if (!req.headers.authorization) return res.status(401).json({ message: "Sign in" });
  req.profile = { _id: profileId };
  return next();
});
stub("controllers/aiChatController.js", {
  saveAIChat: () => {}, getAIChatHistory: () => {}, getLatestAIChat: () => {}, deleteAIChat: () => {},
});
const opened = [];
let stored = null;
stub("utils/googleDrive.js", {
  getDriveFileStream: async (account, fileId) => {
    opened.push(`${account}/${fileId}`);
    return stored
      ? { status: 200, headers: new Headers({ "content-type": "image/png" }), data: Readable.from([stored]) }
      : { status: 404, headers: new Headers(), data: Readable.from([]) };
  },
});
process.env.IMAGE_CACHE_DIR = path.join(require("node:os").tmpdir(), `connect-caption-test-${process.pid}`);

const app = express();
app.use(express.json());
app.use("/api/ai-chat", require("../Routes/aiChatRoutes"));
let base;
let server;
let bigPhoto;
test.before(async () => {
  server = http.createServer(app).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/ai-chat/photo-caption`;
  bigPhoto = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#4080c0" } }).png().toBuffer();
  stored = bigPhoto;
});
test.after(() => {
  server.close();
  require("node:fs").rmSync(process.env.IMAGE_CACHE_DIR, { recursive: true, force: true });
});

const realPost = axios.post;
const realGet = axios.get;
let calls = [];
const provider = (answer) => {
  calls = [];
  axios.post = async (url, body) => {
    calls.push({ url, body: JSON.parse(JSON.stringify(body)) });
    return answer({ url, body });
  };
};
test.beforeEach(() => {
  profileId = `u${Math.random()}`;
  provider(() => ({ status: 200, data: { choices: [{ message: { content: "Blue all the way to the horizon" } }] } }));
});
test.afterEach(() => {
  axios.post = realPost;
  axios.get = realGet;
});

const send = async ({ photos = [], signedIn = true, ...fields } = {}) => {
  const form = new FormData();
  Object.entries(fields).forEach(([name, value]) => form.append(name, value));
  photos.forEach((photo, i) => form.append("photos", new Blob([photo], { type: "image/jpeg" }), `p${i}.jpg`));
  const response = await fetch(base, { method: "POST", body: form, headers: signedIn ? { authorization: "t" } : {} });
  return { status: response.status, body: await response.json() };
};
const sentParts = () => calls[0].body.messages.at(-1).content;
const sentImages = () => sentParts().filter((part) => part.type === "image_url");

test("the photos themselves reach a Groq model that can see, made small", async () => {
  const { status, body } = await send({ photos: [bigPhoto, bigPhoto], language: "eng" });
  assert.equal(status, 200);
  assert.deepEqual(body, { caption: "Blue all the way to the horizon", photos: 2 });
  assert.equal(calls[0].body.model, "qwen/qwen3.8-27b");
  assert.equal(calls[0].body.reasoning_effort, "none");
  // Several photos travel as one grid: the model charges per picture.
  assert.equal(sentImages().length, 1);
  assert.match(sentParts()[0].text, /grid of 2 separate photos/);
  const sizeSent = async () => {
    const [head, data] = sentImages()[0].image_url.url.split(",");
    assert.equal(head, "data:image/jpeg;base64");
    const { width, height } = await sharp(Buffer.from(data, "base64")).metadata();
    return [width, height];
  };
  assert.deepEqual(await sizeSent(), [1024, 1024]);
  calls = [];
  await send({ photos: [bigPhoto] });
  assert.deepEqual(await sizeSent(), [1024, 683]);
});

test("every photo of a grid is in it", async () => {
  const colours = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
  const photos = await Promise.all(colours.map((background) =>
    sharp({ create: { width: 800, height: 800, channels: 3, background } }).jpeg().toBuffer()));
  await send({ photos });
  const grid = Buffer.from(sentImages()[0].image_url.url.split(",")[1], "base64");
  const { data, info } = await sharp(grid).raw().toBuffer({ resolveWithObject: true });
  const at = (x, y) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)].map((v) => (v > 128 ? 1 : 0)).join("");
  assert.deepEqual([at(250, 250), at(770, 250), at(250, 770), at(770, 770)], ["100", "010", "001", "110"]);
});

test("a short wait when the shared limit is reached, instead of an error", async () => {
  let count = 0;
  provider(() => {
    count += 1;
    return count === 1
      ? { status: 429, data: { error: { message: "Rate limit reached. Please try again in 40ms. Need more tokens?" } } }
      : { status: 200, data: { choices: [{ message: { content: "Calm blue morning" } }] } };
  });
  const { status, body } = await send({ photos: [bigPhoto] });
  assert.deepEqual([status, body.caption, count], [200, "Calm blue morning", 2]);
});

test("draft, place, feeling and language go along; tags are kept without their ids", async () => {
  provider(() => ({ status: 200, data: { choices: [{ message: { content: '"Lake day with Rafi Khan"' } }] } }));
  const draft = "lake with @[Rafi Khan](64f0c2)";
  const { body } = await send({ photos: [bigPhoto], draft, location: "Sylhet", feeling: "happy", language: "bn" });
  const text = sentParts()[0].text;
  for (const part of ["Bangla", "Sylhet", "happy", "lake with Rafi Khan"]) assert.ok(text.includes(part), part);
  assert.ok(!JSON.stringify(calls[0].body).includes("64f0c2"));
  assert.equal(body.caption, "Lake day with @[Rafi Khan](64f0c2)");
});

test("photos already uploaded here are opened from our own storage only", async () => {
  opened.length = 0;
  axios.get = async () => assert.fail("no other address may be opened");
  const own = "https://onlinestorefrontsigns.com/api/media/acc1/1AbCdEfGhIjKlMn/a.png";
  const { status, body } = await send({
    urls: JSON.stringify([own, "http://169.254.169.254/latest/meta-data", "https://example.com/x.jpg"]),
  });
  assert.equal(status, 200);
  assert.equal(body.photos, 1);
  assert.deepEqual(opened, ["acc1/1AbCdEfGhIjKlMn"]);
});

test("the website sends its request as JSON", async () => {
  const response = await fetch(base, {
    method: "POST",
    headers: { authorization: "t", "content-type": "application/json" },
    body: JSON.stringify({ urls: ["https://x.test/api/media/acc1/1AbCdEfGhIjKlMn/a.png"], draft: "hi there", language: "eng" }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).photos, 1);
  assert.match(sentParts()[0].text, /hi there/);
});

test("a draft that is no text does not leave the request without an answer", async () => {
  const response = await fetch(base, {
    method: "POST",
    headers: { authorization: "t", "content-type": "application/json" },
    body: '{"draft":{"toString":null},"urls":[]}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 400);
});

test("at most four photos are sent", async () => {
  const urls = Array.from({ length: 6 }, (_, i) => `https://x.test/api/media/acc1/1AbCdEfGhIjKl${i}Z/a.png`);
  const { body } = await send({ photos: [bigPhoto], urls: JSON.stringify(urls) });
  assert.equal(body.photos, 4);
});

test("a failure is told, never covered by a made-up caption", async () => {
  provider(() => ({ status: 429, data: { error: { message: "Rate limit reached for organization org_1" } } }));
  const busy = await send({ photos: [bigPhoto] });
  assert.equal(busy.status, 429);
  assert.match(busy.body.message, /busy/);

  provider(() => ({ status: 401, data: { error: { message: "Incorrect API key provided: sk-1" } } }));
  const broken = await send({ photos: [bigPhoto] });
  assert.equal(broken.status, 502);
  assert.ok(!/key|sk-/i.test(broken.body.message));

  const unreadable = await send({ photos: [Buffer.from("not a picture")] });
  assert.equal(unreadable.status, 422);
  assert.equal((await send({})).status, 400);
  assert.equal((await send({ photos: [bigPhoto], signedIn: false })).status, 401);
});

test("one person cannot use up the limit everybody shares", async () => {
  const statuses = [];
  for (let i = 0; i < 21; i += 1) statuses.push((await send({ photos: [bigPhoto] })).status);
  assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.at(-1)], [20, 429]);
});
