// Downloads from YouTube and Facebook: what may be asked for, how much of it,
// and what other services get to see. Run: node --test services/downloads.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const stub = (request, exports) => {
  const file = require.resolve(request);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
process.env.COBALT_API_KEY = "test-only-key";
process.env.YOUTUBE_API_KEY = "test-only-key";
process.env.YT_DL_USE_YTDL_CORE = "false";
process.env.YT_DLP_PATH = process.execPath; // never started: see below
delete process.env.COBALT_API_URL;

const { startYtDlp } = require("./ytDlpProcess");
const started = [];
let play = () => {};
stub("./ytDlpProcess", {
  startYtDlp: (bin, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    started.push(args);
    setImmediate(play, child, args);
    return child;
  },
});
const kept = [];
stub("../utils/mediaStorage", { storeMedia: async (file) => { kept.push({ ...file, size: fs.statSync(file.filePath).size }); return { secure_url: "https://files.example/1", provider: "gdrive" }; } });
stub("../utils/db", { isValidId: () => true, pickModelFields: (_model, data) => data, prisma: { watch: { findFirst: async () => null, findMany: async () => [] } } });
stub("../config/prisma", { isMySQLReady: () => false });
stub("../utils/generateThumbnail", async () => null);
stub("../controllers/monetizationSettingsController", { loadFeatureFlags: async () => ({}) });
let home = "";
stub("../utils/cobaltTunnelSync", { getCobaltUrl: () => home });

// oEmbed titles and searches: no request leaves this machine.
const axios = require("axios");
const asked = [];
let google = () => ({ data: { items: [] } });
axios.get = async (url, options) => {
  asked.push(String(url));
  if (String(url).includes("googleapis.com")) return google(options);
  throw new Error("offline");
};
const realRequest = axios.request.bind(axios);

const yt = require("./ytDownloadService");
const cobalt = require("./ytCobaltFallback");
const { saveStream, openOffered } = require("./downloadFile");
const controller = require("../controllers/ytDownloadController");
const { normalizeFacebookUrl } = require("./fbDownloadService");

const ID = "dQw4w9WgXcQ";
const LINK = `https://youtu.be/${ID}`;
const call = async (handler, me, query) => {
  const res = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ query, headers: {}, params: {}, protocol: "https", get: () => "api.example", profile: me && { _id: me } }, res);
  return { ...res.body, status: res.statusCode };
};
const ended = async (id) => {
  for (let i = 0; i < 400; i += 1) {
    const state = await yt.getProgress(id);
    if (state.status !== "running") return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the job did not end");
};
const finish = (child, args, code = 0, bytes = 2000) => {
  if (bytes) fs.writeFileSync(args[args.indexOf("-o") + 1].replace("%(ext)s", "mp4"), Buffer.alloc(bytes));
  child.stdout.emit("data", Buffer.from("A video\n"));
  child.emit("close", code);
};
const partsOf = (id) => fs.readdirSync(yt.DOWNLOAD_DIR).filter((name) => name.startsWith(id));

test("yt-dlp only ever gets the address of a video, as an address", async () => {
  assert.equal((await call(controller.startDownload, null, { url: LINK })).status, 401);
  for (const url of ["--version youtube.com", ["--version", LINK], "https://example.com/?youtube.com", "https://www.youtube.com/@channel"]) {
    assert.equal((await call(controller.startDownload, "ann", { url })).status, 400, String(url));
  }
  assert.equal(started.length, 0);

  play = finish;
  const { status, progress_id: id } = await call(controller.startDownload, "ann", { url: LINK, post_as_watch: "false" });
  assert.equal(status, 202);
  assert.equal((await ended(id)).status, "completed");
  assert.deepEqual(started[0].slice(-2), ["--", `https://www.youtube.com/watch?v=${ID}`]);
  assert.ok(started[0].includes("!is_live") && started[0].includes("--max-filesize"));
  assert.equal(kept[0].size, 2000);
  assert.deepEqual(partsOf(id), []);
});

test("three open downloads per person, and the next one when one has ended", async () => {
  const waiting = [];
  play = (child, args) => waiting.push(() => finish(child, args));
  const start = async (me) => call(controller.startDownload, me, { url: LINK, post_as_watch: "false" });
  const mine = [await start("bob"), await start("bob"), await start("bob")];
  assert.deepEqual(mine.map((job) => job.status), [202, 202, 202]);
  const more = await start("bob");
  assert.equal(more.status, 429);
  assert.match(more.error, /other downloads/);
  while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 5)); // two places
  play = finish;
  waiting.splice(0).forEach((end) => end());
  await ended(mine[0].progress_id);
  const next = await start("bob");
  assert.equal(next.status, 202);
  for (const job of [...mine, next]) await ended(job.progress_id);
});

test("a failed download names none of our machines, and leaves no file behind", async () => {
  const run = async () => ended((await call(controller.startDownload, "cat", { url: LINK, post_as_watch: "false" })).progress_id);
  home = "http://127.0.0.1:9"; // nobody answers there
  play = (child, args) => {
    fs.writeFileSync(args[args.indexOf("-o") + 1].replace("%(ext)s", "mp4.part"), "x");
    child.stderr.emit("data", Buffer.from("ERROR: [youtube] secret-host.example: HTTP Error 403\n"));
    child.emit("close", 1);
  };
  const id = (await call(controller.startDownload, "cat", { url: LINK, post_as_watch: "false" })).progress_id;
  assert.equal((await ended(id)).error, "Download failed. Please try again in a moment.");
  assert.deepEqual(partsOf(id), []);

  const before = started.length;
  play = (child) => child.emit("close", 101);
  assert.match((await run()).error, /^Live broadcasts/);
  assert.equal(started.length, before + 1, "not tried again");
  home = "";
});

test("a video whose picture is too large is refused, not saved as its sound", async () => {
  let attempts = 0;
  play = (child, args) => {
    attempts += 1;
    // What yt-dlp leaves behind: the sound alone, and no error
    fs.writeFileSync(args[args.indexOf("-o") + 1].replace("%(ext)s", "f140.m4a"), Buffer.alloc(2000));
    child.emit("close", 0);
  };
  const before = kept.length;
  const id = (await call(controller.startDownload, "large", { url: LINK })).progress_id;
  const state = await ended(id);
  assert.equal(state.status, "failed");
  assert.match(state.error, /too large to save/);
  assert.equal(attempts, 1, "every attempt would load gigabytes again");
  assert.equal(kept.length, before);
  assert.deepEqual(partsOf(id), []);
});

test("our Cobalt key goes to our own instance only", () => {
  assert.deepEqual(cobalt.getCobaltInstances(), []);
  home = "https://home.example/";
  assert.deepEqual(cobalt.getCobaltInstances(), ["https://home.example"]);
  home = "";
});

test("an address another service names must be public, unless it is on its own host", async () => {
  const server = http.createServer((_req, res) => res.end(Buffer.alloc(5000))).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const own = `http://127.0.0.1:${server.address().port}`;
  const file = path.join(os.tmpdir(), `connect-test-${process.pid}.bin`);
  const offline = axios.get;
  axios.get = (url, options) => realRequest({ ...options, url, method: "get" });
  try {
    assert.equal(await saveStream((await openOffered(`${own}/a.mp4`, own)).data, file), 5000);
    await assert.rejects(saveStream((await openOffered(`${own}/a.mp4`, own)).data, file, { maxBytes: 1000 }), /too large/);
    await assert.rejects(openOffered(`${own}/a.mp4`, "https://cobalt.example"), /cannot be used/);
    await assert.rejects(openOffered("http://169.254.169.254/latest", "https://cobalt.example"), /cannot be used/);
    await assert.rejects(openOffered("file:///etc/hosts", "https://cobalt.example"));
  } finally {
    axios.get = offline;
    server.close();
    fs.rmSync(file, { force: true });
  }
});

test("searching: signed in, the same words once, and Google's own errors stay in the log", async () => {
  google = () => ({ data: { items: [{ id: { videoId: ID }, snippet: { title: "A &amp; B" } }] } });
  const count = () => asked.filter((url) => url.includes("googleapis.com")).length;
  assert.equal((await call(controller.searchVideos, null, { q: "music" })).status, 401);
  assert.equal(count(), 0);
  assert.equal((await call(controller.searchVideos, "ann", { q: "music" })).items[0].title, "A & B");
  assert.equal((await call(controller.searchVideos, "bob", { q: "Music " })).items.length, 1);
  assert.equal(count(), 1);
  google = () => { throw Object.assign(new Error("x"), { response: { status: 403, data: { error: { message: "quota of project 1234" } } } }); };
  const failed = await call(controller.searchVideos, "ann", { q: "other" });
  assert.equal(failed.status, 429, "a 5xx would send the clients to another server");
  assert.doesNotMatch(failed.error, /1234/);
  google = () => ({ data: { items: [] } });
  for (let i = 0; i < 98; i += 1) await call(controller.searchVideos, "ann", { q: `words ${i}` });
  assert.equal((await call(controller.searchVideos, "ann", { q: "one more" })).status, 429);
  assert.equal((await call(controller.searchVideos, "bob", { q: "one more" })).status, 200);
});

test("the program knows none of our keys, and ends with everything it started", { timeout: 30000 }, async () => {
  const run = (code, timeoutMs) =>
    new Promise((resolve, reject) => {
      const child = startYtDlp(process.execPath, ["-e", code], { timeoutMs });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve({ out, timedOut: Boolean(child.timedOut) }));
    });
  const { out } = await run("console.log(JSON.stringify(process.env))", 20000);
  assert.ok(JSON.parse(out).PATH || JSON.parse(out).Path);
  assert.doesNotMatch(out, /test-only-key/);

  // The grandchild keeps the output open: "close" comes only when it is gone too.
  const long = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit'});setTimeout(()=>{},60000)";
  const began = Date.now();
  assert.equal((await run(long, 1500)).timedOut, true);
  assert.ok(Date.now() - began < 20000);
});

test("a Facebook link is always an address of Facebook", () => {
  for (const link of ["--version facebook.com", "https://example.com/?facebook.com", ""]) assert.equal(normalizeFacebookUrl(link), null, link);
});
