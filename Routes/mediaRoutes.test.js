const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");

// Its own cache folder, set before the module reads it
process.env.IMAGE_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "connect-images-test-"));

const express = require("express");
const sharp = require("sharp");
const images = require("../utils/imageVariants");

// A stand-in for Google Drive: no network, and every download is counted
const drive = { files: new Map(), downloads: 0, answers: [] };
const drivePath = require.resolve("../utils/googleDrive");
require.cache[drivePath] = {
  id: drivePath,
  filename: drivePath,
  loaded: true,
  exports: {
    getDriveFileStream: async (account, fileId, range) => {
      drive.downloads += 1;
      const forced = drive.answers.shift();
      if (forced) return { status: forced, headers: {}, data: Readable.from([Buffer.from("{}")]) };
      const file = drive.files.get(fileId);
      if (!file) return { status: 404, headers: {}, data: Readable.from([Buffer.from("{}")]) };
      const body = range ? file.buffer.subarray(0, 10) : file.buffer;
      return {
        status: range ? 206 : 200,
        headers: new Headers({ "content-type": file.mimeType, "content-length": String(body.length) }),
        data: Readable.from([body]),
      };
    },
    getDriveFileMeta: async (account, fileId) => {
      const file = drive.files.get(fileId);
      return file ? { mimeType: file.mimeType, size: file.buffer.length } : null;
    },
    getDriveStorageStatus: async () => [],
    isDriveStorageEnabled: async () => true,
  },
};

const app = express();
app.use("/api/media", require("./mediaRoutes"));
let base;
let server;
test.before(async () => {
  server = http.createServer(app).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/media/drive1`;
});
test.after(() => {
  server.close();
  fs.rmSync(process.env.IMAGE_CACHE_DIR, { recursive: true, force: true });
});

// Noise, so the files have a realistic size
const picture = async (width, height, format = "jpeg") => {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 31 + ((i * i) >> 7)) & 255;
  return sharp(raw, { raw: { width, height, channels: 3 } })[format]().toBuffer();
};
let nextId = 0;
const store = (buffer, mimeType) => {
  nextId += 1;
  const id = `file_0000000000${nextId}`;
  drive.files.set(id, { buffer, mimeType });
  return id;
};
const get = async (url, headers) => {
  const response = await fetch(url, { headers });
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
};

test("?w= returns a small WebP, and Drive is asked only once", async () => {
  const original = await picture(1600, 1200);
  const id = store(original, "image/jpeg");
  drive.downloads = 0;

  const first = await get(`${base}/${id}/a.jpg?w=640`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "image/webp");
  assert.match(first.headers.get("cache-control"), /max-age=31536000/);
  const meta = await sharp(first.body).metadata();
  assert.deepEqual([meta.width, meta.height], [640, 480]);
  assert.ok(first.body.length < original.length / 3);

  await get(`${base}/${id}/a.jpg?w=640`);
  await get(`${base}/${id}/a.jpg?w=96`);
  const full = await get(`${base}/${id}/a.jpg`);
  assert.ok(full.body.equals(original), "without ?w the original is unchanged");
  assert.equal(drive.downloads, 1);
});

test("simultaneous first views share one download", async () => {
  const id = store(await picture(900, 900), "image/jpeg");
  drive.downloads = 0;
  const all = await Promise.all([96, 384, 640, 640, 640].map((w) => get(`${base}/${id}/a.jpg?w=${w}`)));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(drive.downloads, 1);
});

test("odd widths round up to a known size, nonsense is ignored", async () => {
  assert.equal(images.pickWidth("41"), 96);
  assert.equal(images.pickWidth("700"), 960);
  assert.equal(images.pickWidth("99999"), 1920);
  for (const bad of [undefined, "", "abc", "-5", "0", "Infinity"]) assert.equal(images.pickWidth(bad), null);
});

test("a picture smaller than the box is never enlarged", async () => {
  const id = store(await picture(200, 100, "png"), "image/png");
  const { body } = await get(`${base}/${id}/a.png?w=1280`);
  assert.equal((await sharp(body).metadata()).width, 200);
});

test("phone photos keep the right way up", async () => {
  const sideways = await sharp(await picture(800, 400)).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const { body } = await get(`${base}/${store(sideways, "image/jpeg")}/a.jpg?w=384`);
  const meta = await sharp(body).metadata();
  assert.ok(meta.height > meta.width);
});

test("animations, broken pictures, videos and SVG are sent as they are", async () => {
  const frames = await sharp(Buffer.alloc(40 * 80 * 3, 90), { raw: { width: 40, height: 80, channels: 3, pageHeight: 40 } })
    .gif({ delay: [100, 100] }).toBuffer().catch(() => null);
  const cases = [
    [Buffer.from("not really a picture, just bytes"), "image/jpeg"],
    [Buffer.alloc(5000, 7), "video/mp4"],
    [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml"],
  ];
  if (frames && ((await sharp(frames).metadata()).pages || 1) > 1) cases.push([frames, "image/gif"]);
  for (const [buffer, mimeType] of cases) {
    const sent = await get(`${base}/${store(buffer, mimeType)}/a?w=640`);
    assert.equal(sent.status, 200, mimeType);
    assert.equal(sent.headers.get("content-type"), mimeType);
    assert.ok(sent.body.equals(buffer), mimeType);
  }
});

test("byte ranges still go straight to Drive", async () => {
  const id = store(Buffer.alloc(5000, 7), "video/mp4");
  const part = await get(`${base}/${id}/a.mp4`, { Range: "bytes=0-9" });
  assert.equal(part.status, 206);
  assert.equal(part.body.length, 10);
});

test("a moment of Drive throttling is retried", async () => {
  const id = store(await picture(700, 700), "image/jpeg");
  drive.answers = [429];
  assert.equal((await get(`${base}/${id}/a.jpg?w=640`)).status, 200);
  drive.answers = [403];
  assert.equal((await get(`${base}/${store(Buffer.alloc(900, 1), "video/mp4")}/a.mp4`)).status, 200);
});

test("failures are never cached", async () => {
  const id = store(await picture(700, 700), "image/jpeg");
  for (const query of ["", "?w=640"]) {
    drive.answers = [429, 429, 429];
    const busy = await get(`${base}/${id}/a.jpg${query}`);
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("cache-control"), "no-store");
    const missing = await get(`${base}/missing_file_000${query}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "no-store");
  }
  assert.equal((await get(`${base}/${id}/a.jpg?w=640`)).status, 200, "works again once Drive does");
});

test("an unchanged picture is answered with 304", async () => {
  const id = store(await picture(500, 500), "image/jpeg");
  const etag = (await get(`${base}/${id}/a.jpg?w=384`)).headers.get("etag");
  // Not fetch(): it adds "Cache-Control: no-cache" here, which asks for a full answer
  const status = await new Promise((resolve, reject) => {
    http.get(`${base}/${id}/a.jpg?w=384`, { headers: { "If-None-Match": etag } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(status, 304);
});

test("an upload is ready before anyone asks Drive, and a deleted one is gone", async () => {
  const buffer = await picture(1000, 1000);
  const id = "uploaded_file_0001";
  await images.rememberUpload({ account: "drive1", fileId: id, mimeType: "image/jpeg", buffer });
  assert.equal((await images.readCached("drive1", id, "w960")).mimeType, "image/webp", "feed size made in advance");
  drive.downloads = 0;
  assert.equal((await get(`${base}/${id}/a.jpg?w=640`)).status, 200);
  assert.equal(drive.downloads, 0);

  await images.forgetImage("drive1", id);
  assert.equal((await get(`${base}/${id}/a.jpg?w=640`)).status, 404);
  assert.equal((await get(`${base}/${id}/a.jpg`)).status, 404);
});

test("a rush of new pictures holds few originals, and the overflow is not kept", async () => {
  const original = await picture(800, 600);
  const id = store(original, "image/jpeg");
  let holding = 0;
  let peak = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const load = async () => {
    holding += 1;
    peak = Math.max(peak, holding);
    await gate;
    holding -= 1;
    return { mimeType: "image/jpeg", buffer: original };
  };
  const rush = Array.from({ length: 66 }, (_, i) => images.getImage("drive1", `rush_00000000${i}`, 96, load));

  // Every place is taken: the original is streamed, and only kept for a minute
  while (holding < 6) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const overflow = await get(`${base}/${id}/a.jpg?w=96`);
  assert.equal(overflow.status, 200);
  assert.ok(overflow.body.equals(original));
  assert.equal(overflow.headers.get("cache-control"), "public, max-age=60");

  release();
  for (const image of await Promise.all(rush)) assert.equal(image.mimeType, "image/webp");
  assert.equal(peak, 6);
  const later = await get(`${base}/${id}/a.jpg?w=96`);
  assert.equal(later.headers.get("content-type"), "image/webp", "back to small copies afterwards");
});
