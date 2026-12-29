// A YouTube video plays as a stream while its download is still on the way.
//
// The download takes a while: YouTube -> our storage -> the phone. Until the
// file is there, the player gets an address on this server that plays at once:
//
//   the sound alone   one plain AAC file, with seeking (byte ranges)
//   picture + sound   an HLS stream (YouTube has no plain file with both)
//
// YouTube's own addresses only work from the computer that asked for them, so
// every byte passes through here. The player never sees a YouTube address: it
// gets a ticket (signed, a few hours) and the lists of an HLS stream are
// rewritten to point back at this server.
//
// Where the bytes come from follows the admin's downloader setting:
//   the downloader server (ytv-dl): its /resolve and /relay. Each request
//     there keeps a whole process busy, on a small shared host, so only a few
//     go at a time, in bounded pieces. Nothing stays open there while somebody
//     listens; this server holds the listener's connection and asks for the
//     next piece when it is needed.
//   yt-dlp on this computer: the same, without the detour.
const crypto = require("crypto");
const axios = require("axios");
const { youtubeVideoId, youtubeWatchUrl } = require("../utils/youtubeLink");

const TICKET_SECONDS = 6 * 60 * 60;
// A stream address at YouTube lasts about six hours; it is asked for again
// well before, and at once when YouTube refuses it.
const RESOLVE_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const RESOLVE_SPARE_MS = 10 * 60 * 1000;
// A failed lookup is not repeated for every listener tap.
const RESOLVE_FAIL_MS = 30 * 1000;
const MAX_RESOLVED = 300;
// The first piece is small, so the music starts soon; the next ones are large,
// so a song is a handful of requests.
const FIRST_PIECE_BYTES = 256 * 1024;
const PIECE_BYTES = 2 * 1024 * 1024;
const MAX_PIECE_BYTES = 4 * 1024 * 1024;
const MAX_HEIGHT = Math.max(144, parseInt(process.env.YT_STREAM_MAX_HEIGHT || "480", 10) || 480);
const FIRST_HEIGHT = 360;
// Responses being sent right now, in all and for one person.
const MAX_OPEN = Math.max(4, parseInt(process.env.YT_STREAM_MAX_OPEN || "60", 10) || 60);
const MAX_OPEN_EACH = 8;

const STREAM_HOST = /^([a-z0-9-]+\.)+googlevideo\.com$/;

/** Only YouTube's own media servers are ever fetched from. */
const isStreamAddress = (address) => {
  try {
    const url = new URL(String(address));
    return (
      url.protocol === "https:" &&
      (url.port === "" || url.port === "443") &&
      !url.username &&
      !url.password &&
      STREAM_HOST.test(url.hostname.toLowerCase())
    );
  } catch (_) {
    return false;
  }
};

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

// A key of its own, made from the server's secret: a ticket can never pass as
// a sign-in token, nor the other way round.
const ticketKey = () => {
  const secret = String(process.env.JWT_SECRET_KEY || "");
  if (!secret) return null;
  return crypto.createHmac("sha256", secret).update("yt-stream-ticket-v1").digest();
};

const sign = (text) => {
  const key = ticketKey();
  if (!key) return null;
  return crypto.createHmac("sha256", key).update(text).digest("base64url").slice(0, 27);
};

const sameText = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/** The ticket for one video, for one person, until `expires` (seconds). */
const makeTicket = ({ videoId, audio, profileId, expires }) => {
  const body = Buffer.from(
    [videoId, audio ? "a" : "v", String(profileId || ""), Number(expires).toString(36)].join("~"),
  ).toString("base64url");
  const mark = sign(body);
  return mark ? `${body}.${mark}` : null;
};

/** What a ticket stands for, or null: forged, damaged or used up. */
const readTicket = (ticket, now = Date.now()) => {
  const [body, mark, ...rest] = String(ticket || "").split(".");
  if (!body || !mark || rest.length) return null;
  const expected = sign(body);
  if (!expected || !sameText(mark, expected)) return null;
  const [videoId, kind, profileId, expires36] = Buffer.from(body, "base64url").toString().split("~");
  const expires = parseInt(expires36, 36);
  if (!youtubeVideoId(youtubeWatchUrl(videoId)) || !Number.isFinite(expires)) return null;
  if (expires * 1000 <= now) return null;
  return { videoId, audio: kind === "a", profileId: profileId || "", expires };
};

/** A mark on an address inside a rewritten list: only ours are passed on. */
const signAddress = (ticket, address) => sign(`${ticket}\n${address}`);

// ---------------------------------------------------------------------------
// Where the bytes come from
// ---------------------------------------------------------------------------

const liveServerUrl = () =>
  String(process.env.YT_DL_LIVE_SERVER_URL || "https://mystorefrontsigns.com/ytv-dl").replace(/\/+$/, "");

const liveHeaders = (more = {}) => {
  const key = process.env.YT_DL_LIVE_SERVER_KEY;
  return key ? { ...more, "X-Stream-Key": key } : more;
};

// Few requests at a time to the downloader server (see the top of this file):
// more than one, so a slow answer from YouTube does not hold everybody up.
const LIVE_PARALLEL = Math.max(1, Math.min(4, parseInt(process.env.YT_STREAM_LIVE_PARALLEL || "2", 10) || 2));
const FETCH_TIMEOUT_MS = 30000;
let liveBusy = 0;
const liveWaiting = [];
const fewAtATime = (work) =>
  new Promise((resolve, reject) => {
    const run = () => {
      liveBusy += 1;
      Promise.resolve()
        .then(work)
        .then(resolve, reject)
        .finally(() => {
          liveBusy -= 1;
          const next = liveWaiting.shift();
          if (next) next();
        });
    };
    if (liveBusy < LIVE_PARALLEL) run();
    else liveWaiting.push(run);
  });

const noStream = (message, status = 404) => Object.assign(new Error(message), { status, noStream: true });

const liveBackend = {
  name: "live-server",
  resolve: ({ videoId, audio }) =>
    fewAtATime(async () => {
      const response = await axios.get(`${liveServerUrl()}/resolve`, {
        params: { url: youtubeWatchUrl(videoId), audio: audio ? "true" : "false" },
        headers: liveHeaders(),
        timeout: 120000,
        validateStatus: () => true,
      });
      if (response.status === 200 && response.data?.url) return response.data;
      const detail = String(response.data?.detail || response.data?.error || `HTTP ${response.status}`);
      // 404: the downloader has no stream for this video (or is an older
      // version without /resolve). Anything else: it could not be asked.
      throw noStream(detail.slice(0, 300), response.status === 404 ? 404 : 503);
    }),
  fetch: ({ address, range, userAgent }) =>
    fewAtATime(() =>
      axios.get(`${liveServerUrl()}/relay`, {
        params: { u: address },
        headers: liveHeaders({
          ...(range ? { Range: range } : {}),
          ...(userAgent ? { "X-Upstream-User-Agent": userAgent } : {}),
        }),
        responseType: "arraybuffer",
        timeout: FETCH_TIMEOUT_MS,
        maxContentLength: MAX_PIECE_BYTES + 1024,
        validateStatus: () => true,
      }),
    ),
};

const localBackend = {
  name: "yt-dlp",
  resolve: async ({ videoId, audio }) => {
    const { resolveStreamWithYtDlp } = require("./ytDlpRunner");
    const found = await resolveStreamWithYtDlp({ url: youtubeWatchUrl(videoId), audio });
    if (!found) throw noStream("No stream for this video");
    return found;
  },
  fetch: ({ address, range, userAgent }) =>
    axios.get(address, {
      headers: {
        ...(range ? { Range: range } : {}),
        ...(userAgent ? { "User-Agent": userAgent } : {}),
        Accept: "*/*",
        "Accept-Encoding": "identity",
      },
      responseType: "arraybuffer",
      timeout: FETCH_TIMEOUT_MS,
      maxContentLength: MAX_PIECE_BYTES + 1024,
      maxRedirects: 3,
      // A range may be sent on to another of YouTube's servers; nowhere else.
      beforeRedirect: (options) => {
        if (!isStreamAddress(`https://${options.hostname}${options.path || "/"}`)) {
          throw new Error("Redirect off YouTube");
        }
      },
      validateStatus: () => true,
    }),
};

let backendOverride = null;
const pickBackend = async () => {
  if (backendOverride) return backendOverride;
  // Read here, not at the top: the download service loads this file too.
  const { shouldUseLiveYtServer } = require("./ytDownloadService");
  return (await shouldUseLiveYtServer()) ? liveBackend : localBackend;
};

// ---------------------------------------------------------------------------
// Finding the stream of a video (kept for a while: every piece needs it)
// ---------------------------------------------------------------------------

const resolved = new Map(); // "videoId:a|v" -> { promise, until }

const cleanStream = (data, backend) => {
  const kind = data?.kind === "hls" ? "hls" : data?.kind === "file" ? "file" : "";
  if (!kind || !isStreamAddress(data.url)) return null;
  const size = Number(data.size);
  return {
    kind,
    url: String(data.url),
    userAgent: String(data.user_agent || data.userAgent || "").slice(0, 300),
    size: kind === "file" && Number.isFinite(size) && size > 0 ? size : 0,
    mime: kind === "hls" ? "application/vnd.apple.mpegurl" : String(data.mime || "audio/mp4").slice(0, 60),
    hasVideo: kind === "hls" || data.has_video === true,
    title: String(data.title || "").slice(0, 300),
    duration: Number(data.duration) > 0 ? Number(data.duration) : 0,
    expiresAt: (Number(data.expires) > 0 ? Number(data.expires) * 1000 : Date.now() + 3600000),
    backend,
  };
};

const forget = (videoId, audio) => resolved.delete(`${videoId}:${audio ? "a" : "v"}`);

/** The stream of a video, asked for once however many pieces want it. */
const resolveStream = (videoId, audio, now = Date.now()) => {
  const key = `${videoId}:${audio ? "a" : "v"}`;
  const kept = resolved.get(key);
  if (kept && kept.until > now) return kept.promise;

  const entry = { until: now + 150000, promise: null };
  entry.promise = (async () => {
    const backend = await pickBackend();
    const stream = cleanStream(await backend.resolve({ videoId, audio }), backend);
    if (!stream) throw noStream("No stream for this video");
    entry.until = Math.min(Date.now() + RESOLVE_MAX_AGE_MS, stream.expiresAt - RESOLVE_SPARE_MS);
    return stream;
  })();
  entry.promise.catch(() => {
    // Not asked again at once; a little later it may well work.
    entry.until = Date.now() + RESOLVE_FAIL_MS;
  });
  resolved.set(key, entry);
  if (resolved.size > MAX_RESOLVED) resolved.delete(resolved.keys().next().value);
  return entry.promise;
};

// ---------------------------------------------------------------------------
// The sound file: byte ranges
// ---------------------------------------------------------------------------

/**
 * What a Range header asks of a file of `size` bytes: { start, end } (both
 * included), null for the whole file, or "bad" when it cannot be given.
 */
const parseRange = (header, size) => {
  if (!header) return null;
  const found = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!found || (!found[1] && !found[2])) return "bad";
  let start;
  let end;
  if (!found[1]) {
    // The last so many bytes.
    const last = Number(found[2]);
    if (!last) return "bad";
    start = Math.max(0, size - last);
    end = size - 1;
  } else {
    start = Number(found[1]);
    end = found[2] ? Math.min(Number(found[2]), size - 1) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return "bad";
  return { start, end };
};

const totalOf = (contentRange) => {
  const found = /\/(\d+)\s*$/.exec(String(contentRange || ""));
  return found ? Number(found[1]) : 0;
};

/**
 * One request for bytes of a stream. What went wrong on the way (no answer, a
 * server in between in trouble) is tried once more; a plain "no" is not.
 */
const ask = async (stream, request) => {
  try {
    const response = await stream.backend.fetch(request);
    if (response.status < 500) return response;
  } catch (_) {
    // Tried again below.
  }
  try {
    return await stream.backend.fetch(request);
  } catch (error) {
    throw Object.assign(new Error(`No answer for a stream piece (${error.message})`), { status: 502 });
  }
};

/** Bytes start..end of a stream's file. Throws with .status on a refusal. */
const fetchBytes = async (stream, start, end) => {
  const response = await ask(stream, {
    address: stream.url,
    range: `bytes=${start}-${end}`,
    userAgent: stream.userAgent,
  });
  if (response.status !== 206 && !(response.status === 200 && start === 0)) {
    throw Object.assign(new Error(`Stream piece refused (${response.status})`), { status: response.status });
  }
  const body = Buffer.from(response.data);
  if (!body.length) throw Object.assign(new Error("Empty stream piece"), { status: 502 });
  return {
    // Never more than was asked for, whatever came back.
    body: body.length > end - start + 1 ? body.subarray(0, end - start + 1) : body,
    total: totalOf(response.headers?.["content-range"]) || Number(response.headers?.["content-length"]) || 0,
  };
};

// YouTube refuses an address that is used up (403/410): a new one is asked
// for, once.
const usedUp = (error) => error?.status === 403 || error?.status === 410;

const fetchBytesAnew = async (ticket, stream, start, end) => {
  try {
    return { stream, ...(await fetchBytes(stream, start, end)) };
  } catch (error) {
    if (!usedUp(error)) throw error;
    forget(ticket.videoId, ticket.audio);
    const fresh = await resolveStream(ticket.videoId, ticket.audio);
    if (fresh.kind !== "file") throw error;
    return { stream: fresh, ...(await fetchBytes(fresh, start, end)) };
  }
};

/**
 * Sends the sound file, or the range the player asked for. The listener's
 * connection is this server's to hold; a piece is fetched only when the
 * listener has taken the one before.
 */
const sendFile = async (req, res, ticket) => {
  let stream = await resolveStream(ticket.videoId, ticket.audio);
  if (stream.kind !== "file") throw noStream("No sound file for this video");

  // Its size, when the lookup did not say: the start of the file does.
  let probe = null;
  if (!stream.size) {
    probe = await fetchBytesAnew(ticket, stream, 0, FIRST_PIECE_BYTES - 1);
    stream = probe.stream;
    if (!probe.total) throw noStream("Stream of unknown size", 502);
    stream.size = probe.total;
  }
  const size = stream.size;
  const range = parseRange(req.headers.range, size);
  if (range === "bad") {
    res.status(416).set({ "Content-Range": `bytes */${size}`, "Cache-Control": "no-store" }).end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const headers = {
    "Content-Type": stream.mime,
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
  };
  if (req.method === "HEAD") {
    res.status(range ? 206 : 200).set(headers).end();
    return;
  }

  let gone = false;
  res.on("close", () => {
    gone = true;
  });
  const sent = () =>
    new Promise((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
    });

  // The first piece before anything is promised: when YouTube refuses it, the
  // player gets a plain "no" and asks for a new link.
  const firstWant = Math.min(FIRST_PIECE_BYTES, end - start + 1);
  let piece;
  if (probe && start === 0) {
    piece = probe.body.subarray(0, firstWant);
  } else {
    const got = await fetchBytesAnew(ticket, stream, start, start + firstWant - 1);
    stream = got.stream;
    piece = got.body;
  }
  if (gone) return;
  res.status(range ? 206 : 200).set(headers);

  let at = start;
  try {
    for (;;) {
      at += piece.length;
      if (!res.write(piece) && !gone) await sent();
      if (at > end || gone) break;
      const got = await fetchBytesAnew(ticket, stream, at, Math.min(at + PIECE_BYTES, end + 1) - 1);
      stream = got.stream;
      piece = got.body;
      if (gone) break;
    }
    if (!gone) res.end();
  } catch (error) {
    // The headers are out: all that is left is to break off, so the player
    // asks again from where it is.
    console.warn("[yt-stream] sound file broke off:", error.message);
    res.destroy();
  }
};

// ---------------------------------------------------------------------------
// HLS: the lists point back at this server
// ---------------------------------------------------------------------------

const attributeOf = (line, name) => {
  const found = new RegExp(`(?:^|[:,])${name}=("[^"]*"|[^,]*)`).exec(line);
  return found ? found[1].replace(/^"|"$/g, "") : "";
};

const dropAttribute = (line, name) =>
  line.replace(new RegExp(`,${name}=("[^"]*"|[^,]*)`), "").replace(new RegExp(`:${name}=("[^"]*"|[^,]*),?`), ":");

/**
 * YouTube's list of streams (every size, two codecs, subtitles) as the player
 * gets it: H.264 only (every phone plays it), up to MAX_HEIGHT, 360p first
 * (what a player starts with), no subtitles. `link(address)` gives the
 * address on this server for one of YouTube's.
 */
const rewriteMaster = (text, baseAddress, link) => {
  const lines = String(text).split(/\r?\n/);
  const variants = [];
  const audio = [];
  const head = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF")) {
      let address = "";
      while (i + 1 < lines.length && !address) {
        i += 1;
        if (lines[i].trim() && !lines[i].trim().startsWith("#")) address = lines[i].trim();
      }
      const height = Number((/x(\d+)/.exec(attributeOf(line, "RESOLUTION")) || [])[1]) || 0;
      if (address) variants.push({ line, address, height, codecs: attributeOf(line, "CODECS") });
    } else if (line.startsWith("#EXT-X-MEDIA")) {
      if (attributeOf(line, "TYPE") === "AUDIO") audio.push(line);
    } else if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF") || line.startsWith("#EXT-X-SESSION")) {
      // Not needed to play.
    } else if (line.startsWith("#")) {
      head.push(line);
    }
  }

  const h264 = variants.filter((variant) => /avc1/i.test(variant.codecs));
  const playable = h264.length ? h264 : variants;
  let kept = playable.filter((variant) => variant.height && variant.height <= MAX_HEIGHT);
  if (!kept.length && playable.length) {
    kept = [[...playable].sort((a, b) => (a.height || 1e9) - (b.height || 1e9))[0]];
  }
  if (!kept.length) return null;
  const startWith = [...kept].sort(
    (a, b) => Math.abs(a.height - FIRST_HEIGHT) - Math.abs(b.height - FIRST_HEIGHT),
  )[0];
  kept = [startWith, ...kept.filter((variant) => variant !== startWith)];

  const absolute = (address) => new URL(address, baseAddress).toString();
  const groups = new Set(kept.map((variant) => attributeOf(variant.line, "AUDIO")).filter(Boolean));
  const out = head.includes("#EXTM3U") ? [...head] : ["#EXTM3U", ...head];
  for (const line of audio) {
    if (!groups.has(attributeOf(line, "GROUP-ID"))) continue;
    const address = attributeOf(line, "URI");
    if (!address) continue;
    const linked = link(absolute(address), "list");
    if (!linked) return null;
    out.push(line.replace(/URI="[^"]*"/, `URI="${linked}"`));
  }
  for (const variant of kept) {
    const linked = link(absolute(variant.address), "list");
    if (!linked) return null;
    out.push(dropAttribute(dropAttribute(variant.line, "SUBTITLES"), "CLOSED-CAPTIONS"), linked);
  }
  return `${out.join("\n")}\n`;
};

/** One stream's list of pieces, each piece addressed on this server. */
const rewritePlaylist = (text, baseAddress, link) => {
  const absolute = (address) => new URL(address, baseAddress).toString();
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      // The start piece of an fMP4 stream, or a key: an address in a tag.
      const address = /URI="([^"]*)"/.exec(line);
      if (!address) {
        out.push(line);
        continue;
      }
      const linked = link(absolute(address[1]), "piece");
      if (!linked) return null;
      out.push(line.replace(/URI="[^"]*"/, `URI="${linked}"`));
    } else {
      const linked = link(absolute(line), "piece");
      if (!linked) return null;
      out.push(linked);
    }
  }
  return out.length ? `${out.join("\n")}\n` : null;
};

/** The whole of something small at YouTube: a list, or one piece. */
const fetchWhole = async (stream, address) => {
  const response = await ask(stream, { address, userAgent: stream.userAgent });
  if (response.status !== 200) {
    throw Object.assign(new Error(`Stream piece refused (${response.status})`), { status: response.status });
  }
  return {
    body: Buffer.from(response.data),
    type: String(response.headers?.["content-type"] || "").split(";")[0].trim(),
  };
};

/**
 * The address on this server for one of YouTube's, inside the lists of the
 * stream with this ticket. Relative to the list it stands in (they are all in
 * ".../stream/<ticket>/"), so it is right behind any proxy.
 */
const linker = (ticketText) => (address, what) => {
  if (!isStreamAddress(address)) return null;
  const mark = signAddress(ticketText, address);
  if (!mark) return null;
  const name = what === "list" ? "list.m3u8" : /\.(mp4|m4s|m4a|m4v)(\?|$)|\/mime\/(video|audio)%2Fmp4/i.test(address) ? "piece.mp4" : "piece.ts";
  return `${name}?u=${Buffer.from(address).toString("base64url")}&s=${mark}`;
};

/** The address a list or piece request is about, when it is one we gave out. */
const addressOf = (ticketText, query) => {
  let address = "";
  try {
    address = Buffer.from(String(query?.u || ""), "base64url").toString();
  } catch (_) {
    return null;
  }
  const mark = signAddress(ticketText, address);
  if (!address || !mark || !sameText(String(query?.s || ""), mark)) return null;
  return isStreamAddress(address) ? address : null;
};

const LIST_TYPE = "application/vnd.apple.mpegurl";

const sendMaster = async (req, res, ticket, ticketText) => {
  const send = async (stream) => {
    const { body } = await fetchWhole(stream, stream.url);
    return rewriteMaster(body.toString("utf8"), stream.url, linker(ticketText));
  };
  let stream = await resolveStream(ticket.videoId, ticket.audio);
  if (stream.kind !== "hls") throw noStream("No video stream for this video");
  let text;
  try {
    text = await send(stream);
  } catch (error) {
    if (!usedUp(error)) throw error;
    forget(ticket.videoId, ticket.audio);
    stream = await resolveStream(ticket.videoId, ticket.audio);
    if (stream.kind !== "hls") throw error;
    text = await send(stream);
  }
  if (!text) throw noStream("No stream a phone can play", 502);
  res.status(200).set({ "Content-Type": LIST_TYPE, "Cache-Control": "private, no-store" });
  res.end(req.method === "HEAD" ? undefined : text);
};

const sendPlaylist = async (req, res, ticket, ticketText) => {
  const address = addressOf(ticketText, req.query);
  if (!address) throw noStream("Not an address of this stream", 400);
  const stream = await resolveStream(ticket.videoId, ticket.audio);
  const { body } = await fetchWhole(stream, address);
  const text = rewritePlaylist(body.toString("utf8"), address, linker(ticketText));
  if (!text) throw noStream("Empty stream list", 502);
  res.status(200).set({ "Content-Type": LIST_TYPE, "Cache-Control": "private, no-store" });
  res.end(req.method === "HEAD" ? undefined : text);
};

const sendPiece = async (req, res, ticket, ticketText, fileName) => {
  const address = addressOf(ticketText, req.query);
  if (!address) throw noStream("Not an address of this stream", 400);
  const stream = await resolveStream(ticket.videoId, ticket.audio);
  const { body, type } = await fetchWhole(stream, address);
  const fallback = fileName.endsWith(".mp4") ? "video/mp4" : "video/mp2t";
  res.status(200).set({
    "Content-Type": /^(video|audio)\//.test(type) ? type : fallback,
    "Content-Length": String(body.length),
    // The piece itself never changes, and its address is the listener's own.
    "Cache-Control": "private, max-age=3600",
  });
  res.end(req.method === "HEAD" ? undefined : body);
};

// ---------------------------------------------------------------------------
// The two requests
// ---------------------------------------------------------------------------

const open = new Map(); // profile id -> responses being sent
let openAll = 0;

/** Counts a response in; false when there are too many already. */
const enter = (profileId, res) => {
  const mine = open.get(profileId) || 0;
  if (openAll >= MAX_OPEN || mine >= MAX_OPEN_EACH) return false;
  openAll += 1;
  open.set(profileId, mine + 1);
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    openAll -= 1;
    const now = (open.get(profileId) || 1) - 1;
    if (now > 0) open.set(profileId, now);
    else open.delete(profileId);
  };
  res.once("close", leave);
  res.once("finish", leave);
  return true;
};

/**
 * The address that plays a YouTube video for this person right now:
 * { stream_url, kind, has_video, expires_at, title, duration }.
 * `baseUrl` is this server's own address up to the routes of this file.
 */
const streamLinkFor = async ({ url, audio, profileId, baseUrl, now = Date.now() }) => {
  const videoId = youtubeVideoId(url);
  if (!videoId) throw noStream("Not a YouTube video", 400);
  if (!ticketKey()) throw noStream("Streaming is not set up on this server", 503);
  const stream = await resolveStream(videoId, !!audio, now);
  // The sound alone was asked for and YouTube only has the HLS stream for
  // this video: that plays the same song. The ticket says what was asked.
  const expires = Math.floor(Math.min(now + TICKET_SECONDS * 1000, Math.max(stream.expiresAt, now + 600000)) / 1000);
  const ticket = makeTicket({ videoId, audio: !!audio, profileId, expires });
  const file = stream.kind === "hls" ? "master.m3u8" : "audio.m4a";
  return {
    stream_url: `${String(baseUrl).replace(/\/+$/, "")}/stream/${ticket}/${file}`,
    kind: stream.kind,
    has_video: stream.hasVideo,
    expires_at: expires * 1000,
    title: stream.title,
    duration: stream.duration,
    youtube_id: videoId,
  };
};

/** Answers a request for a file of a stream ("/stream/:ticket/:file"). */
const serveStream = async (req, res, { ticketText, fileName }) => {
  const ticket = readTicket(ticketText);
  if (!ticket) {
    res.status(403).set("Cache-Control", "no-store").json({ error: "This stream link has ended." });
    return;
  }
  if (!enter(ticket.profileId, res)) {
    res.status(429).set({ "Retry-After": "2", "Cache-Control": "no-store" }).json({ error: "Too many streams at once." });
    return;
  }
  try {
    if (fileName === "audio.m4a") await sendFile(req, res, ticket);
    else if (fileName === "master.m3u8") await sendMaster(req, res, ticket, ticketText);
    else if (fileName === "list.m3u8") await sendPlaylist(req, res, ticket, ticketText);
    else if (fileName === "piece.ts" || fileName === "piece.mp4") await sendPiece(req, res, ticket, ticketText, fileName);
    else res.status(404).set("Cache-Control", "no-store").json({ error: "Not found" });
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = error.noStream ? error.status || 404 : usedUp(error) ? 410 : 502;
    if (!error.noStream) console.warn("[yt-stream]", fileName, "failed:", error.message);
    res.status(status).set("Cache-Control", "no-store").json({ error: error.noStream ? error.message : "The stream broke off." });
  }
};

module.exports = {
  streamLinkFor,
  serveStream,
  // For tests
  makeTicket,
  readTicket,
  parseRange,
  rewriteMaster,
  rewritePlaylist,
  isStreamAddress,
  linker,
  addressOf,
  resolveStream,
  _setBackend: (backend) => {
    backendOverride = backend;
    resolved.clear();
  },
  _limits: { FIRST_PIECE_BYTES, PIECE_BYTES, MAX_OPEN_EACH },
  _backends: { live: liveBackend, local: localBackend },
};
