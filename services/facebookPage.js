/**
 * Reads a public Facebook video or reel from its desktop page: the MP4 with
 * sound, the caption and the picture. It needs no other program, so it also
 * works where yt-dlp does not.
 *
 * The app does the same on the phone: src/lib/facebookPage.ts.
 */
const { publicGet } = require("../utils/publicFetch");

const MAX_PAGE_BYTES = 12 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 20000;
// Without these Facebook answers with an error or its log-in page.
const PAGE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Fetch-Mode": "navigate",
};

// Best first. The value is a JSON string; null when that quality does not exist.
const FILE_KEYS = ["browser_native_hd_url", "playable_url_quality_hd", "browser_native_sd_url", "playable_url"];
// A page also holds the next reels. Right before a video's links stands its
// number: "dash_manifest_url":"https:\/\/www.facebook.com\/dash_mpd_debug.mpd?v=<number>&...".
const NEAR = 4000;
const OWNER = /\.mpd\?v=(\d+)/g;

const positionsOf = (text, word) => {
  const found = [];
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) found.push(at);
  return found;
};

const isMediaUrl = (value) => /^https:\/\/([a-z0-9-]+\.)*fbcdn\.net\//i.test(value);

/** Is what stands at `at` about this video? */
const belongsTo = (html, at, videoId) => {
  const before = html.slice(Math.max(0, at - NEAR), at);
  const owner = [...before.matchAll(OWNER)].pop();
  return owner ? owner[1] === videoId : new RegExp(`(^|\\D)${videoId}(\\D|$)`).test(before);
};

/** VP9 in an MP4: iPhones can't keep it in Photos, and not all play it. H.264 plays everywhere. */
const isVp9 = (url) => {
  try {
    const { vencode_tag: tag } = JSON.parse(Buffer.from(new URL(url).searchParams.get("efg"), "base64").toString());
    return /compressed_source|vp9|av1/i.test(tag);
  } catch (_) {
    return false;
  }
};

/** The MP4 of the video with this number, or "". */
const fileOf = (html, videoId) => {
  const files = [];
  for (const key of FILE_KEYS) {
    const name = `"${key}":"`;
    for (const at of positionsOf(html, name)) {
      if (!belongsTo(html, at, videoId)) continue;
      const start = at + name.length;
      const end = html.indexOf('"', start);
      if (end === -1) continue;
      try {
        const url = JSON.parse(`"${html.slice(start, end)}"`);
        if (isMediaUrl(url)) files.push(url);
      } catch (_) {}
    }
  }
  return files.find((url) => !isVp9(url)) || files[0] || "";
};

const NAMED = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
const decodeEntities = (text) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|quot|apos|lt|gt));/gi, (all, hex, dec, name) => {
    if (name) return NAMED[name.toLowerCase()];
    const code = parseInt(hex || dec, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

const metaOf = (html, property) => {
  const start = `<meta property="${property}" content="`;
  const at = html.indexOf(start);
  if (at === -1) return "";
  const end = html.indexOf('"', at + start.length);
  return end === -1 ? "" : decodeEntities(html.slice(at + start.length, end));
};

const numberIn = (url) => {
  const m = /[?&](?:v|video_id)=(\d{5,})/.exec(url) || /\/(?:reels?|videos?)\/(?:[^/?#]+\/)*?(\d{5,})/i.exec(url);
  return m ? m[1] : "";
};

/** `pageUrl`: where the page really came from, after redirects. */
const parseFacebookPage = (html, { videoId = "", pageUrl = "" } = {}) => {
  const page = String(html || "");
  const id = videoId || numberIn(pageUrl) || numberIn(metaOf(page, "og:url"));
  return {
    id,
    videoUrl: id ? fileOf(page, id) : "",
    title: metaOf(page, "og:title"),
    description: metaOf(page, "og:description"),
    thumbnail: metaOf(page, "og:image"),
  };
};

const readFacebookPage = async (url, videoId) => {
  const res = await publicGet(url, {
    timeout: PAGE_TIMEOUT_MS,
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS * 2),
    maxContentLength: MAX_PAGE_BYTES,
    responseType: "text",
    headers: PAGE_HEADERS,
    validateStatus: () => true,
  });
  if (res.status >= 400) throw new Error(`Facebook answered HTTP ${res.status}`);
  return parseFacebookPage(res.data, { videoId, pageUrl: res.request?.res?.responseUrl || "" });
};

module.exports = { readFacebookPage, parseFacebookPage };
