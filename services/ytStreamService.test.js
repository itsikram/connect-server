// A YouTube video plays as a stream while its download is on the way. Checked
// here with a stand-in for YouTube: the links people get, the sound file with
// seeking, the HLS lists pointing back at this server, and that nothing but
// YouTube's media servers is ever fetched from.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET_KEY = "stream-test-secret";

const stream = require("./ytStreamService");
const { pickStreamFormat } = require("./ytDlpRunner");

const VIDEO = "kJQP7kiw5Fk";
const PAGE = `https://www.youtube.com/watch?v=${VIDEO}`;
const SOUND = "https://rr2---sn-test.googlevideo.com/videoplayback?expire=1999999999&id=abc&itag=140";
const MASTER = "https://manifest.googlevideo.com/api/manifest/hls_variant/expire/1999999999/id/abc/file/index.m3u8";
const LIST = (itag) => `https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/1999999999/id/abc/itag/${itag}/playlist/index.m3u8`;
const PIECE = (itag, n) => `https://rr2---sn-test.googlevideo.com/videoplayback/id/abc/itag/${itag}/sq/${n}/file/seg.ts`;

// The file is never made: byte n of it is n % 251.
const SIZE = 9 * 1024 * 1024 + 321;
const bytes = (start, end) => {
  const out = Buffer.alloc(end - start + 1);
  for (let i = 0; i < out.length; i += 1) out[i] = (start + i) % 251;
  return out;
};

const variant = (height, itag, codecs, audio) =>
  `#EXT-X-STREAM-INF:BANDWIDTH=${height * 2000},CODECS="${codecs}",RESOLUTION=${Math.round((height * 16) / 9)}x${height},FRAME-RATE=24,VIDEO-RANGE=SDR,AUDIO="${audio}",SUBTITLES="vtt",CLOSED-CAPTIONS=NONE\n${LIST(itag)}`;
const MASTER_TEXT = [
  "#EXTM3U",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  `#EXT-X-MEDIA:URI="${LIST(233)}",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,AUTOSELECT=YES`,
  `#EXT-X-MEDIA:URI="${LIST(234)}",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,AUTOSELECT=YES`,
  `#EXT-X-MEDIA:URI="${LIST("vtt")}",TYPE=SUBTITLES,GROUP-ID="vtt",LANGUAGE="en",NAME="English",DEFAULT=NO,AUTOSELECT=YES`,
  variant(240, 229, "avc1.4D4015,mp4a.40.5", 233),
  variant(360, 230, "avc1.4D401E,mp4a.40.2", 234),
  variant(480, 231, "avc1.4D401E,mp4a.40.2", 234),
  variant(720, 232, "avc1.4D401F,mp4a.40.2", 234),
  variant(144, 269, "avc1.4D400C,mp4a.40.5", 233),
  variant(360, 605, "vp09.00.21.08,mp4a.40.2", 234),
  variant(1080, 270, "avc1.640028,mp4a.40.2", 234),
  "",
].join("\n");
const listText = (itag) =>
  ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:8", "#EXTINF:5.0,", PIECE(itag, 0), "#EXTINF:5.0,", PIECE(itag, 1), "#EXT-X-ENDLIST", ""].join("\n");

/** Stands in for YouTube (through either downloader). */
const makeBackend = () => {
  const backend = {
    name: "test",
    resolves: 0,
    fetched: [],
    refuseNext: 0,
    trouble: [],
    hold: null,
    soundOnly: true,
    size: SIZE,
    resolve: async ({ audio }) => {
      backend.resolves += 1;
      const base = { user_agent: "TestAgent/1", title: "Song", duration: 282, expires: 1999999999 };
      return audio && backend.soundOnly
        ? { ...base, kind: "file", url: `${SOUND}&n=${backend.resolves}`, size: backend.size, mime: "audio/mp4", has_video: false }
        : { ...base, kind: "hls", url: MASTER, size: null, has_video: true };
    },
    fetch: async ({ address, range, userAgent }) => {
      backend.fetched.push({ address, range: range || "", userAgent });
      if (backend.hold) await backend.hold;
      if (backend.refuseNext > 0) {
        backend.refuseNext -= 1;
        return { status: 403, data: Buffer.from("no"), headers: {} };
      }
      const trouble = backend.trouble.shift();
      if (trouble === "silence") throw new Error("timeout of 30000ms exceeded");
      if (trouble) return { status: trouble, data: Buffer.from("bad gateway"), headers: {} };
      if (address.startsWith(SOUND)) {
        const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range);
        const end = Math.min(Number(b), backend.size - 1);
        return {
          status: 206,
          data: bytes(Number(a), end),
          headers: { "content-range": `bytes ${a}-${end}/${backend.size}`, "content-type": "audio/mp4" },
        };
      }
      if (address === MASTER) return { status: 200, data: Buffer.from(MASTER_TEXT), headers: { "content-type": "application/vnd.apple.mpegurl" } };
      const list = /\/itag\/(\w+)\/playlist\//.exec(address);
      if (list) return { status: 200, data: Buffer.from(listText(list[1])), headers: { "content-type": "application/vnd.apple.mpegurl" } };
      if (/\/sq\/\d+\//.test(address)) return { status: 200, data: Buffer.from(`piece of ${address}`), headers: { "content-type": "application/octet-stream" } };
      return { status: 404, data: Buffer.alloc(0), headers: {} };
    },
  };
  return backend;
};

let server;
let origin;
let backend;

test.before(async () => {
  const app = express();
  app.get("/api/yt-download/stream/:ticket/:file", (req, res) =>
    stream.serveStream(req, res, { ticketText: req.params.ticket, fileName: req.params.file }),
  );
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(
  () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
);
test.beforeEach(() => {
  backend = makeBackend();
  stream._setBackend(backend);
});

const linkFor = (audio, more = {}) =>
  stream.streamLinkFor({ url: PAGE, audio, profileId: "person-1", baseUrl: `${origin}/api/yt-download`, ...more });

const get = (url, headers = {}, method = "GET") =>
  new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, agent: false }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });

// ---------------------------------------------------------------------------

test("a ticket is for one video and one person, for a while, and cannot be made up", () => {
  const soon = Math.floor(Date.now() / 1000) + 60;
  const ticket = stream.makeTicket({ videoId: VIDEO, audio: true, profileId: "person-1", expires: soon });
  assert.deepEqual(stream.readTicket(ticket), { videoId: VIDEO, audio: true, profileId: "person-1", expires: soon });

  const [body, mark] = ticket.split(".");
  const other = Buffer.from(`dQw4w9WgXcQ~a~person-1~${soon.toString(36)}`).toString("base64url");
  assert.equal(stream.readTicket(`${other}.${mark}`), null, "another video with this mark");
  assert.equal(stream.readTicket(`${body}.${mark.slice(0, -1)}x`), null, "a changed mark");
  assert.equal(stream.readTicket(body), null);
  assert.equal(stream.readTicket(""), null);
  assert.equal(stream.readTicket(ticket, (soon + 1) * 1000), null, "after its time");

  const old = stream.makeTicket({ videoId: VIDEO, audio: false, profileId: "p", expires: 1000 });
  assert.equal(stream.readTicket(old), null);

  // Neither passes for the other: a ticket is no sign-in token.
  assert.throws(() => jwt.verify(ticket, process.env.JWT_SECRET_KEY));
  const token = jwt.sign({ user_id: "u1" }, process.env.JWT_SECRET_KEY);
  assert.equal(stream.readTicket(token), null);

  process.env.JWT_SECRET_KEY = "another-secret";
  assert.equal(stream.readTicket(ticket), null, "made with another secret");
  process.env.JWT_SECRET_KEY = "stream-test-secret";
});

test("only YouTube's media servers count as a stream address", () => {
  assert.ok(stream.isStreamAddress(SOUND));
  assert.ok(stream.isStreamAddress(MASTER));
  for (const address of [
    "http://rr2---sn-test.googlevideo.com/videoplayback",
    "https://googlevideo.com.evil.example/videoplayback",
    "https://evil.example/?x=.googlevideo.com",
    "https://user@rr2.googlevideo.com/x",
    "https://rr2.googlevideo.com:8443/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "file:///etc/passwd",
    "",
  ]) {
    assert.equal(stream.isStreamAddress(address), false, address);
  }
});

test("a Range header is read like a player sends it", () => {
  assert.equal(stream.parseRange(undefined, 1000), null);
  assert.deepEqual(stream.parseRange("bytes=0-", 1000), { start: 0, end: 999 });
  assert.deepEqual(stream.parseRange("bytes=0-1", 1000), { start: 0, end: 1 });
  assert.deepEqual(stream.parseRange("bytes=500-2000", 1000), { start: 500, end: 999 });
  assert.deepEqual(stream.parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(stream.parseRange("bytes=-5000", 1000), { start: 0, end: 999 });
  for (const bad of ["bytes=1000-", "bytes=5-2", "bytes=-", "bytes=a-b", "items=0-5", "bytes=0-1,5-9", "bytes=-0"]) {
    assert.equal(stream.parseRange(bad, 1000), "bad", bad);
  }
});

test("the link: a sound file for the sound, an HLS stream for the picture", async () => {
  const sound = await linkFor(true);
  assert.match(sound.stream_url, new RegExp(`^${origin}/api/yt-download/stream/[\\w-]+\\.[\\w-]+/audio\\.m4a$`));
  assert.equal(sound.kind, "file");
  assert.equal(sound.has_video, false);
  assert.equal(sound.title, "Song");
  assert.equal(sound.youtube_id, VIDEO);
  assert.ok(sound.expires_at > Date.now() + 5 * 60 * 1000);
  assert.ok(sound.expires_at <= Date.now() + 6 * 60 * 60 * 1000 + 1000);

  const video = await linkFor(false);
  assert.match(video.stream_url, /\/master\.m3u8$/);
  assert.equal(video.kind, "hls");
  assert.equal(video.has_video, true);
  // No YouTube address is ever handed out.
  assert.doesNotMatch(JSON.stringify([sound, video]), /googlevideo/);

  // Asked once per video and kind, however often the link is wanted.
  await linkFor(true);
  await linkFor(false);
  assert.equal(backend.resolves, 2);
});

test("no link for what is not a YouTube video, or when it cannot be found", async () => {
  await assert.rejects(linkFor(true, { url: "https://example.com/watch?v=kJQP7kiw5Fk" }), { status: 400 });
  await assert.rejects(linkFor(true, { url: "--exec=calc" }), { status: 400 });

  backend.resolve = async () => {
    backend.resolves += 1;
    throw Object.assign(new Error("No stream"), { status: 404, noStream: true });
  };
  await assert.rejects(linkFor(true), { status: 404 });
  // Not asked again for every tap.
  await assert.rejects(linkFor(true), { status: 404 });
  assert.equal(backend.resolves, 1);

  // An address anywhere else is not taken for a stream.
  backend.resolve = async () => ({ kind: "file", url: "https://evil.example/song.m4a", size: 10, expires: 1999999999 });
  await assert.rejects(linkFor(false), { status: 404 });
});

test("the sound file plays from the start: small first piece, then large ones", async () => {
  const { stream_url: url } = await linkFor(true);
  const response = await get(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "audio/mp4");
  assert.equal(response.headers["accept-ranges"], "bytes");
  assert.equal(Number(response.headers["content-length"]), SIZE);
  assert.match(response.headers["cache-control"], /no-store/);
  assert.equal(response.body.length, SIZE);
  assert.ok(response.body.equals(bytes(0, SIZE - 1)));

  const { FIRST_PIECE_BYTES, PIECE_BYTES } = stream._limits;
  const ranges = backend.fetched.map((call) => call.range);
  assert.equal(ranges[0], `bytes=0-${FIRST_PIECE_BYTES - 1}`);
  assert.equal(ranges[1], `bytes=${FIRST_PIECE_BYTES}-${FIRST_PIECE_BYTES + PIECE_BYTES - 1}`);
  assert.equal(ranges.length, 1 + Math.ceil((SIZE - FIRST_PIECE_BYTES) / PIECE_BYTES));
  assert.ok(backend.fetched.every((call) => call.userAgent === "TestAgent/1"));
});

test("the sound file can be sought in (what an iPhone asks first, the middle, the end)", async () => {
  const { stream_url: url } = await linkFor(true);

  const probe = await get(url, { Range: "bytes=0-1" });
  assert.equal(probe.status, 206);
  assert.equal(probe.headers["content-range"], `bytes 0-1/${SIZE}`);
  assert.ok(probe.body.equals(bytes(0, 1)));
  assert.equal(backend.fetched.at(-1).range, "bytes=0-1");

  const middle = await get(url, { Range: "bytes=3000000-3000999" });
  assert.equal(middle.status, 206);
  assert.equal(middle.headers["content-range"], `bytes 3000000-3000999/${SIZE}`);
  assert.ok(middle.body.equals(bytes(3000000, 3000999)));

  const rest = await get(url, { Range: `bytes=${SIZE - 500000}-` });
  assert.equal(rest.status, 206);
  assert.equal(rest.body.length, 500000);
  assert.ok(rest.body.equals(bytes(SIZE - 500000, SIZE - 1)));

  const tail = await get(url, { Range: "bytes=-100" });
  assert.equal(tail.headers["content-range"], `bytes ${SIZE - 100}-${SIZE - 1}/${SIZE}`);

  const past = await get(url, { Range: `bytes=${SIZE}-` });
  assert.equal(past.status, 416);
  assert.equal(past.headers["content-range"], `bytes */${SIZE}`);

  const before = backend.fetched.length;
  const head = await get(url, {}, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers["content-length"]), SIZE);
  assert.equal(backend.fetched.length, before, "asking about it fetches nothing");
});

test("a listener who stops listening costs nothing more", async () => {
  // A long mix: far more than the network between here and the listener can
  // hold for later.
  backend.size = 2 * 1024 * 1024 * 1024;
  const whole = Math.ceil(backend.size / stream._limits.PIECE_BYTES);
  const { stream_url: url } = await linkFor(true);
  const request = http.get(url, { agent: false });
  const response = await new Promise((resolve) => request.on("response", resolve));
  assert.equal(Number(response.headers["content-length"]), backend.size);
  response.pause(); // The player's buffer is full: it reads no further.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const whileWaiting = backend.fetched.length;
  assert.ok(whileWaiting < whole / 10, `fetched ${whileWaiting} of ${whole} pieces for a listener that takes none`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(backend.fetched.length <= whileWaiting + 1, "and it stays there");
  request.destroy(); // The player is closed.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const afterwards = backend.fetched.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(backend.fetched.length, afterwards);
});

test("an address YouTube has used up is asked for again, and the song goes on", async () => {
  const { stream_url: url } = await linkFor(true);
  assert.equal(backend.resolves, 1);
  backend.refuseNext = 1;
  const response = await get(url, { Range: "bytes=1000-1999" });
  assert.equal(response.status, 206);
  assert.ok(response.body.equals(bytes(1000, 1999)));
  assert.equal(backend.resolves, 2);
  assert.match(backend.fetched.at(-1).address, /&n=2$/, "from the new address");

  // Refused again with the new address: the player is told plainly, and asks
  // for a new link.
  backend.refuseNext = 5;
  const failed = await get(url, { Range: "bytes=1000-1999" });
  assert.equal(failed.status, 410);
  assert.match(failed.headers["cache-control"], /no-store/);
});

test("trouble on the way is tried once more, for the sound and for the picture", async () => {
  const sound = await linkFor(true);
  backend.trouble = [502]; // a server in between is in trouble
  const part = await get(sound.stream_url, { Range: "bytes=5000-5999" });
  assert.equal(part.status, 206);
  assert.ok(part.body.equals(bytes(5000, 5999)));
  assert.equal(backend.resolves, 1, "the address itself was fine");

  const video = await linkFor(false);
  backend.trouble = ["silence"]; // no answer in time
  const master = await get(video.stream_url);
  assert.equal(master.status, 200);

  // Twice in a row: the player is told, nothing hangs.
  backend.trouble = ["silence", 503];
  assert.equal((await get(video.stream_url)).status, 502);
  backend.trouble = [503, "silence"];
  assert.equal((await get(sound.stream_url, { Range: "bytes=0-9" })).status, 502);
  assert.equal(backend.trouble.length, 0);
});

test("the list of an HLS stream: what every phone plays, 360p first, all of it on this server", async () => {
  const { stream_url: url } = await linkFor(false);
  const master = await get(url);
  assert.equal(master.status, 200);
  assert.equal(master.headers["content-type"], "application/vnd.apple.mpegurl");
  const text = master.body.toString();
  const lines = text.trim().split("\n");
  assert.equal(lines[0], "#EXTM3U");
  assert.doesNotMatch(text, /googlevideo|SUBTITLES|vp09/);

  const heights = lines.filter((line) => line.startsWith("#EXT-X-STREAM-INF")).map((line) => Number(/x(\d+)/.exec(line)[1]));
  assert.deepEqual(heights, [360, 240, 480, 144]);
  // Both sounds are still there, and every variant names one of them.
  const sounds = lines.filter((line) => line.startsWith("#EXT-X-MEDIA"));
  assert.equal(sounds.length, 2);
  assert.ok(sounds.every((line) => /TYPE=AUDIO/.test(line) && /URI="list\.m3u8\?u=[\w-]+&s=[\w-]+"/.test(line)));
  const links = lines.filter((line) => !line.startsWith("#"));
  assert.equal(links.length, 4);
  assert.ok(links.every((line) => /^list\.m3u8\?u=[\w-]+&s=[\w-]+$/.test(line)));

  // One of its lists, as the player follows it.
  const listUrl = new URL(links[0], url).toString();
  const list = await get(listUrl);
  assert.equal(list.status, 200);
  const listLines = list.body.toString().trim().split("\n");
  assert.doesNotMatch(list.body.toString(), /googlevideo/);
  assert.equal(listLines.at(-1), "#EXT-X-ENDLIST");
  const pieces = listLines.filter((line) => !line.startsWith("#"));
  assert.equal(pieces.length, 2);
  assert.ok(pieces.every((line) => /^piece\.ts\?u=[\w-]+&s=[\w-]+$/.test(line)));

  // And a piece of it.
  const piece = await get(new URL(pieces[1], listUrl).toString());
  assert.equal(piece.status, 200);
  assert.equal(piece.headers["content-type"], "video/mp2t");
  assert.equal(piece.body.toString(), `piece of ${PIECE(230, 1)}`);
  assert.equal(backend.fetched.at(-1).range, "");
});

test("only addresses from its own lists are passed on", async () => {
  const { stream_url: url } = await linkFor(false);
  const master = await get(url);
  const link = master.body.toString().split("\n").find((line) => line.startsWith("list.m3u8"));
  const good = new URL(link, url);
  const before = backend.fetched.length;

  // Another address with the mark of this one.
  const forged = new URL(good);
  forged.searchParams.set("u", Buffer.from(PIECE(232, 7)).toString("base64url"));
  assert.equal((await get(forged.toString())).status, 400);

  // Another site altogether, even with a mark copied over.
  const elsewhere = new URL(good);
  elsewhere.searchParams.set("u", Buffer.from("https://evil.example/x.ts").toString("base64url"));
  assert.equal((await get(elsewhere.toString())).status, 400);

  // No mark, no address.
  const bare = new URL(good);
  bare.searchParams.delete("s");
  assert.equal((await get(bare.toString())).status, 400);
  assert.equal((await get(new URL("piece.ts", url).toString())).status, 400);

  // The mark of one person's link is nothing in another's.
  const other = await linkFor(false, { profileId: "person-2" });
  const moved = new URL(`list.m3u8${good.search}`, other.stream_url);
  assert.equal((await get(moved.toString())).status, 400);

  assert.equal(backend.fetched.length, before, "nothing was fetched for any of them");
});

test("a link that has ended, or was never given, opens nothing", async () => {
  const { stream_url: url } = await linkFor(true);
  const ended = stream.makeTicket({ videoId: VIDEO, audio: true, profileId: "person-1", expires: 1000 });
  for (const ticket of [ended, "abc.def", "nothing"]) {
    const response = await get(url.replace(/stream\/[^/]+\//, `stream/${ticket}/`));
    assert.equal(response.status, 403, ticket);
  }
  assert.equal(backend.fetched.length, 0);
  assert.equal((await get(url.replace("audio.m4a", "secrets.txt"))).status, 404);
  // The sound link plays no video list, and the other way round.
  assert.equal((await get(url.replace("audio.m4a", "master.m3u8"))).status, 404);
});

test("the sound alone of a video that only has an HLS stream is that stream", async () => {
  backend.soundOnly = false;
  const link = await linkFor(true);
  assert.equal(link.kind, "hls");
  assert.match(link.stream_url, /\/master\.m3u8$/);
  assert.equal((await get(link.stream_url)).status, 200);
});

test("one person cannot open streams without end", async () => {
  const { stream_url: url } = await linkFor(true);
  let release;
  backend.hold = new Promise((resolve) => {
    release = resolve;
  });
  const { MAX_OPEN_EACH } = stream._limits;
  const waiting = [];
  for (let i = 0; i < MAX_OPEN_EACH; i += 1) waiting.push(get(url, { Range: `bytes=${i}-${i + 9}` }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const extra = await get(url, { Range: "bytes=0-9" });
  assert.equal(extra.status, 429);
  // Somebody else is not held up by it.
  const other = await linkFor(true, { profileId: "person-2" });
  const theirs = get(other.stream_url, { Range: "bytes=0-9" });
  release();
  backend.hold = null;
  assert.equal((await theirs).status, 206);
  assert.ok((await Promise.all(waiting)).every((response) => response.status === 206));
  // Their places are free again.
  assert.equal((await get(url, { Range: "bytes=0-9" })).status, 206);
});

test("from what yt-dlp finds: the AAC file for the sound, the HLS list for the picture", () => {
  const info = {
    title: "Song",
    duration: 282,
    formats: [
      { format_id: "139", ext: "m4a", protocol: "https", vcodec: "none", acodec: "mp4a.40.5", abr: 49, url: `${SOUND}&itag=139` },
      { format_id: "140-drc", ext: "m4a", protocol: "https", vcodec: "none", acodec: "mp4a.40.2", abr: 130, url: `${SOUND}&drc=1` },
      { format_id: "140", ext: "m4a", protocol: "https", vcodec: "none", acodec: "mp4a.40.2", abr: 130, filesize: 4557665, url: SOUND, http_headers: { "User-Agent": "UA/1" } },
      { format_id: "251", ext: "webm", protocol: "https", vcodec: "none", acodec: "opus", abr: 140, url: `${SOUND}&itag=251` },
      { format_id: "134", ext: "mp4", protocol: "https", vcodec: "avc1.4D401E", acodec: "none", url: `${SOUND}&itag=134` },
      { format_id: "230", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1.4D401E", acodec: "none", url: LIST(230), manifest_url: MASTER },
    ],
  };
  assert.deepEqual(pickStreamFormat(info, true), {
    title: "Song", duration: 282, kind: "file", url: SOUND, user_agent: "UA/1", size: 4557665, mime: "audio/mp4", has_video: false, expires: 1999999999,
  });
  const video = pickStreamFormat(info, false);
  assert.equal(video.kind, "hls");
  assert.equal(video.url, MASTER);
  assert.equal(video.expires, 1999999999);

  // No AAC file: the HLS stream has the song too. Nothing at all: no stream.
  const noSound = { ...info, formats: info.formats.filter((format) => format.ext !== "m4a") };
  assert.equal(pickStreamFormat(noSound, true).kind, "hls");
  assert.equal(pickStreamFormat({ formats: info.formats.slice(3, 5) }, true), null);
  assert.equal(pickStreamFormat({}, false), null);
});
