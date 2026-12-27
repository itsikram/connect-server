// The sound-only version of stored videos, checked on real files that ffmpeg
// makes here: its sound must decode to exactly the same samples.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { after, before, test } = require("node:test");
const express = require("express");
const { path: ffmpeg } = require("@ffmpeg-installer/ffmpeg");

const { createAudioOnlyHandler, parseRange } = require("./audioOnly");
const { planAudioTrack, readAudioTrack } = require("./mp4Audio");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audio-only-"));
const run = (...args) => execFileSync(ffmpeg, ["-v", "error", "-y", ...args], { maxBuffer: 1e9, cwd: dir });
const SOURCES = [
  "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=8",
  "-f", "lavfi", "-i", "sine=frequency=440:beep_factor=4:sample_rate=44100:duration=8",
];
const CODECS = ["-c:v", "mpeg4", "-b:v", "1500k", "-c:a", "aac", "-b:a", "96k"];

const files = {
  front: ["front.mp4", ...CODECS, "-movflags", "+faststart"],
  back: ["back.mp4", ...CODECS],
  late: ["late.mp4", ...CODECS],
  quicktime: ["phone.mov", ...CODECS],
  silent: ["silent.mp4", "-map", "0:v", "-c:v", "mpeg4"],
  fragmented: ["fragmented.mp4", ...CODECS, "-movflags", "frag_keyframe+empty_moov"],
  song: ["song.m4a", "-map", "1:a", "-c:a", "aac"],
};

let server;
let base;
const requests = []; // ranges asked of the storage
const streams = []; // and what it answered with
let storageDown = false;

const getStream = async (account, fileId, range) => {
  if (account !== "drive") return null;
  if (storageDown) throw new Error("Storage is down");
  const name = files[fileId]?.[0];
  if (!name) return { status: 404, headers: {}, data: Readable.from([]) };
  const size = fs.statSync(path.join(dir, name)).size;
  const [, first, last] = /^bytes=(\d+)-(\d*)$/.exec(range);
  const from = Number(first);
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  requests.push([from, end]);
  const data = fs.createReadStream(path.join(dir, name), { start: from, end, highWaterMark: 7001 });
  streams.push(data);
  return { status: 206, headers: new Headers({ "content-range": `bytes ${from}-${end}/${size}` }), data };
};

// A server that has not seen any file yet.
const withNewServer = async (use) => {
  requests.length = 0;
  streams.length = 0;
  const app = express().get("/:account/:fileId/:name?", createAudioOnlyHandler({ getStream }));
  const fresh = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => fresh.once("listening", resolve));
  try {
    await use(`http://127.0.0.1:${fresh.address().port}/drive`);
  } finally {
    fresh.closeAllConnections();
    fresh.close();
  }
};

const allClosed = async () => {
  for (let i = 0; i < 100 && streams.some((stream) => !stream.destroyed); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(streams.filter((stream) => !stream.destroyed).length, 0, "storage streams left open");
};

const get = async (id, range, options) => {
  const response = await fetch(`${base}/drive/${id}/name.mp4?audio=1`, {
    redirect: "manual",
    headers: range ? { Range: range } : {},
    ...options,
  });
  return { response, body: Buffer.from(await response.arrayBuffer()) };
};

const samplesOf = (name) => run("-i", name, "-vn", "-f", "s16le", "-").toString("latin1");

before(async () => {
  for (const [name, ...options] of Object.values(files)) run(...SOURCES, ...options, name);
  const app = express();
  app.get("/:account/:fileId/:name?", createAudioOnlyHandler({ getStream }));
  server = http.createServer(app).listen(0, "127.0.0.1");
  // On a slow computer ffmpeg holds up this process for longer than an idle
  // connection stays open; the next request would meet a closed one.
  server.keepAliveTimeout = 5 * 60 * 1000;
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const id of ["front", "back", "quicktime"]) {
  test(`${id}: same sound, no picture, much smaller`, async () => {
    const { response, body } = await get(id);
    assert.equal(response.status, 200);
    assert.equal(Number(response.headers.get("content-length")), body.length);
    assert.match(response.headers.get("cache-control"), /immutable/);
    const [original] = files[id];
    assert.ok(body.length < fs.statSync(path.join(dir, original)).size / 3);
    fs.writeFileSync(path.join(dir, `out-${original}`), body);
    assert.ok(samplesOf(`out-${original}`) === samplesOf(original), "sound differs");
    assert.throws(() => run("-i", `out-${original}`, "-map", "0:v", "-f", "null", "-"), "still has a picture");
  });
}

test("any part can be asked for on its own", async () => {
  const { body: whole } = await get("front");
  const size = whole.length;
  const ranges = [[0, 0], [0, 1], [0, size - 1], [5000, 5001], [size - 1, size - 1], [size - 4000, size - 1]];
  for (let i = 0; i < 40; i += 1) {
    const start = Math.floor(Math.random() * size);
    ranges.push([start, Math.min(size - 1, start + Math.floor(Math.random() * 60000))]);
  }
  for (const [start, end] of ranges) {
    const { response, body } = await get("front", `bytes=${start}-${end}`);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
    assert.ok(body.equals(whole.subarray(start, end + 1)), `bytes ${start}-${end} differ`);
  }
  const { response, body } = await get("front", "bytes=1000-");
  assert.equal(response.status, 206);
  assert.ok(body.equals(whole.subarray(1000)));
  assert.equal((await get("front", `bytes=${size}-`)).response.status, 416);
});

test("the file's index is read once, also when asked for twice at the same time", async () => {
  await withNewServer(async (url) => {
    const sizes = await Promise.all([1, 2, 3].map(() => fetch(`${url}/front/a.mp4?audio=1`, { method: "HEAD" }).then((r) => r.headers.get("content-length"))));
    assert.equal(new Set(sizes).size, 1);
    assert.ok(Number(sizes[0]) > 0);
    assert.equal(requests.length, 1);
    await allClosed();
  });
});

test("the first play of a file starts without another trip to storage", async () => {
  for (const [id, trips] of [["front", 1], ["back", 2], ["quicktime", 2]]) {
    const { body: known } = await get(id);
    await withNewServer(async (url) => {
      const response = await fetch(`${url}/${id}/a.mp4?audio=1`, { headers: { Range: "bytes=0-" } });
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(known), id);
      assert.equal(requests.length, trips, `${id}: ${JSON.stringify(requests)}`);
      await allClosed();
    });
  }
});

test("the first request for a file may be for any part, or given up on", async () => {
  for (const id of ["front", "back"]) {
    const { body: known } = await get(id);
    for (const start of [1, 3000, Math.floor(known.length / 2), known.length - 1]) {
      await withNewServer(async (url) => {
        const response = await fetch(`${url}/${id}/a.mp4?audio=1`, { headers: { Range: `bytes=${start}-${start + 9000}` } });
        assert.equal(response.status, 206);
        assert.ok(Buffer.from(await response.arrayBuffer()).equals(known.subarray(start, start + 9001)), `${id} from ${start}`);
        await allClosed();
      });
    }
    await withNewServer(async (url) => {
      for (const wait of [0, 2, 15]) {
        const stop = new AbortController();
        const request = fetch(`${url}/${id}/a.mp4?audio=1`, { signal: stop.signal }).then((r) => r.arrayBuffer()).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, wait));
        stop.abort();
        await request;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      await allClosed();
    });
  }
});

test("files without separable sound go to the normal video", async () => {
  for (const id of ["silent", "fragmented", "song"]) {
    const { response } = await get(id);
    assert.equal(response.status, 302, id);
    assert.equal(response.headers.get("location"), `/drive/${id}/name.mp4`);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("missing files and storage trouble are not cached", async () => {
  assert.equal((await get("missing-file")).response.status, 404);
  const response = await fetch(`${base}/nobody/front/a.mp4?audio=1`);
  assert.equal(response.status, 404);
  storageDown = true;
  const down = (await get("late")).response;
  storageDown = false;
  assert.equal(down.status, 502);
  assert.equal(down.headers.get("cache-control"), "no-store");
  assert.equal(down.headers.get("etag"), null);
  assert.equal((await get("late")).response.status, 200);
});

test("pictures between the sound are skipped over when they are big", async () => {
  const original = fs.readFileSync(path.join(dir, "back.mp4"));
  const { plan } = await planAudioTrack(async (start, end) => ({ data: original.subarray(start, end + 1), total: original.length }));
  const read = async (maxGap) => {
    let opened = 0;
    let bytes = 0;
    const parts = [];
    const open = async (start, end) => {
      opened += 1;
      bytes += end - start + 1;
      return Readable.from([original.subarray(start, end + 1)]);
    };
    for await (const part of readAudioTrack(plan, 0, plan.size - 1, open, maxGap)) parts.push(part);
    return { opened, bytes, body: Buffer.concat(parts) };
  };
  const through = await read();
  const skipping = await read(0);
  assert.equal(through.opened, 1);
  assert.ok(skipping.opened > 1);
  assert.equal(skipping.bytes, plan.size - plan.head.length);
  assert.ok(skipping.body.equals(through.body));
});

test("ranges", () => {
  assert.deepEqual(parseRange("bytes=0-", 10), { start: 0, end: 9 });
  assert.deepEqual(parseRange("bytes=2-50", 10), { start: 2, end: 9 });
  assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.equal(parseRange("bytes=10-", 10), false);
  assert.equal(parseRange("bytes=5-2", 10), false);
  assert.equal(parseRange("bytes=-0", 10), false);
  assert.equal(parseRange(undefined, 10), null);
  assert.equal(parseRange("bytes=0-1,4-5", 10), null);
});
