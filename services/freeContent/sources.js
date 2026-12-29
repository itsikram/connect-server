// Free photos and videos for Admin → AI Content Studio → Free content.
//   Pexels, Pixabay  → need a free API key; commercial use is allowed
//   NASA             → images-api.nasa.gov, needs no key; mostly public domain
// Every source answers in one shape, so the rest never asks where it came from.
const crypto = require("crypto");
const axios = require("axios");

const SOURCES = {
  pexels: { label: "Pexels", needsKey: true },
  pixabay: { label: "Pixabay", needsKey: true },
  nasa: { label: "NASA", needsKey: false },
};
const KINDS = ["image", "video"];
const PER_PAGE = 24;
const TIMEOUT_MS = 20000;
// Pixabay asks that answers are kept for 24 hours; it also saves the free quota
const CACHE_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 200;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

const cache = new Map();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const text = (value, max = 300) => String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const secure = (url) => {
  try {
    const parsed = new URL(String(url || "")); // also escapes the spaces NASA leaves in names
    parsed.protocol = "https:";
    return parsed.href;
  } catch {
    return "";
  }
};

/** GET that answers with plain messages: an axios error would carry the key in its address. */
const getJson = async (label, url, { params, headers, fresh = false } = {}) => {
  const keyed = crypto.createHash("sha256").update(JSON.stringify([url, params, headers])).digest("hex");
  const known = cache.get(keyed);
  if (!fresh && known && Date.now() - known.at < CACHE_MS) return known.data;
  let response;
  try {
    response = await axios.get(url, { params, headers, timeout: TIMEOUT_MS, maxContentLength: 8 * 1024 * 1024, validateStatus: () => true });
  } catch {
    throw fail(`${label} did not answer. Try again in a moment.`, 502);
  }
  if (response.status === 429) throw fail(`${label}: the free limit is used up for now. Try again later.`, 429);
  if (response.status === 401 || response.status === 403 || (response.status === 400 && /api key/i.test(String(response.data)))) {
    throw fail(`${label} did not accept the API key.`);
  }
  if (response.status === 404) throw fail(`${label} no longer has this.`, 404);
  if (response.status >= 400 || !response.data || typeof response.data !== "object") throw fail(`${label} could not answer (${response.status}).`, 502);
  cache.set(keyed, { at: Date.now(), data: response.data });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return response.data;
};

/** The sharpest file that still plays on a phone with little data: about 720p. */
const pickVideo = (files) => {
  const usable = files
    .filter((file) => file.url && (!file.size || file.size <= MAX_VIDEO_BYTES))
    .map((file) => ({ ...file, side: Math.min(file.width || 0, file.height || 0) }));
  const fitting = usable.filter((file) => file.side <= 800).sort((a, b) => b.side - a.side);
  return fitting[0] || usable.sort((a, b) => a.side - b.side)[0] || null;
};

// ---- Pexels ----
// ".../video/a-dog-on-the-beach-12345/" → "a dog on the beach"
const slugTitle = (url) => {
  const slug = String(url || "").split("/").filter(Boolean).pop() || "";
  return /[a-z]/i.test(slug) ? text(slug.replace(/-?\d+$/, "").replace(/-/g, " ")) : "";
};
const fromPexels = (kind, raw) => {
  if (!raw?.id) return null;
  const common = { source: "pexels", kind, id: String(raw.id), width: raw.width, height: raw.height, pageUrl: secure(raw.url), description: "", tags: [] };
  if (kind === "image") {
    return { ...common, title: text(raw.alt) || slugTitle(raw.url), author: text(raw.photographer, 80), preview: secure(raw.src?.medium), fileUrl: secure(raw.src?.large2x || raw.src?.large) };
  }
  const file = pickVideo((raw.video_files || []).filter((f) => f.file_type === "video/mp4").map((f) => ({ url: secure(f.link), width: f.width, height: f.height, size: f.size })));
  return { ...common, title: slugTitle(raw.url), author: text(raw.user?.name, 80), preview: secure(raw.image), poster: secure(raw.image), previewVideo: file?.url || "", duration: raw.duration, fileUrl: file?.url || "" };
};
const pexels = {
  search: async ({ kind, q, page, key, fresh }) => {
    const url = kind === "video" ? "https://api.pexels.com/videos/search" : "https://api.pexels.com/v1/search";
    const data = await getJson("Pexels", url, { params: { query: q, page, per_page: PER_PAGE }, headers: { Authorization: key }, fresh });
    return { items: (data.videos || data.photos || []).map((raw) => fromPexels(kind, raw)), more: Boolean(data.next_page) };
  },
  find: async ({ kind, id, key }) => {
    const url = kind === "video" ? `https://api.pexels.com/videos/videos/${id}` : `https://api.pexels.com/v1/photos/${id}`;
    return fromPexels(kind, await getJson("Pexels", url, { headers: { Authorization: key } }));
  },
};

// ---- Pixabay ----
const fromPixabay = (kind, raw) => {
  if (!raw?.id) return null;
  const tags = text(raw.tags).split(",").map((tag) => tag.trim()).filter(Boolean);
  const common = { source: "pixabay", kind, id: String(raw.id), title: tags.slice(0, 4).join(", "), description: "", tags, author: text(raw.user, 80), pageUrl: secure(raw.pageURL) };
  if (kind === "image") {
    return { ...common, width: raw.imageWidth, height: raw.imageHeight, preview: secure(raw.webformatURL), fileUrl: secure(raw.largeImageURL) };
  }
  const file = pickVideo(Object.values(raw.videos || {}));
  return { ...common, width: file?.width, height: file?.height, duration: raw.duration, preview: secure(file?.thumbnail), poster: secure(file?.thumbnail), previewVideo: secure(file?.url), fileUrl: secure(file?.url) };
};
const pixabayUrl = (kind) => (kind === "video" ? "https://pixabay.com/api/videos/" : "https://pixabay.com/api/");
const pixabay = {
  search: async ({ kind, q, page, key, fresh }) => {
    const data = await getJson("Pixabay", pixabayUrl(kind), {
      params: { key, q: q.slice(0, 100), page, per_page: PER_PAGE, safesearch: true, ...(kind === "image" ? { image_type: "photo" } : { video_type: "film" }) },
      fresh,
    });
    return { items: (data.hits || []).map((raw) => fromPixabay(kind, raw)), more: page * PER_PAGE < Number(data.totalHits || 0) };
  },
  find: async ({ kind, id, key }) => fromPixabay(kind, (await getJson("Pixabay", pixabayUrl(kind), { params: { key, id } })).hits?.[0]),
};

// ---- NASA ----
// NASA also shows work of others. What names another owner is left out.
const NASA_OWN = /\b(nasa|jpl|jsc|ksc|gsfc|msfc|usgs|stsci|hubble|webb|goddard|kennedy space center|johnson space center)\b/i;
const OTHERS_RIGHTS = /©|\(c\)\s*\d{4}|copyright|all rights reserved|used with permission|getty|courtesy of (?!nasa)/i;
const fromNasa = (raw) => {
  const data = raw?.data?.[0];
  if (!data?.nasa_id || !KINDS.includes(data.media_type)) return null;
  const creator = text(data.photographer || data.secondary_creator, 80);
  if ((creator && !NASA_OWN.test(creator)) || OTHERS_RIGHTS.test(`${data.title} ${data.description} ${creator}`)) return null;
  const links = (raw.links || []).filter((link) => /\.(jpe?g|png)$/i.test(link.href || ""));
  const named = (name) => links.find((link) => link.href.includes(`~${name}.`));
  const small = named("small") || named("thumb") || named("medium") || links[0];
  const best = named("large") || named("medium") || links.find((link) => Number(link.size) > 0 && link.size < 8e6) || small;
  const image = data.media_type === "image";
  return {
    source: "nasa", kind: data.media_type, id: data.nasa_id,
    title: text(data.title), description: text(data.description, 1500), tags: (data.keywords || []).map((tag) => text(tag, 40)).slice(0, 12),
    author: creator, pageUrl: `https://images.nasa.gov/details/${encodeURIComponent(data.nasa_id)}`,
    width: best?.width, height: best?.height, preview: secure(small?.href), poster: secure((named("medium") || small)?.href),
    fileUrl: image ? secure(best?.href) : "", files: image ? "" : secure(raw.href),
  };
};
const NASA_SEARCH = "https://images-api.nasa.gov/search";
const nasa = {
  search: async ({ kind, q, page, fresh }) => {
    const data = await getJson("NASA", NASA_SEARCH, { params: { q, media_type: kind, page, page_size: PER_PAGE }, fresh });
    return { items: (data.collection?.items || []).map(fromNasa), more: (data.collection?.links || []).some((link) => link.rel === "next") };
  },
  find: async ({ id }) => {
    const data = await getJson("NASA", NASA_SEARCH, { params: { nasa_id: id } });
    const item = fromNasa(data.collection?.items?.[0]);
    if (!item || item.kind !== "video") return item;
    // The files of a video are listed apart, by name only: ask how big each one is
    const names = (await getJson("NASA", item.files)).filter((name) => /\.mp4$/i.test(name));
    for (const size of ["medium", "small", "mobile", "large", "preview", "orig"]) {
      const url = secure(names.find((name) => name.includes(`~${size}.`)));
      if (!url) continue;
      const head = await axios.head(url, { timeout: TIMEOUT_MS, validateStatus: () => true }).catch(() => null);
      const bytes = Number(head?.headers?.["content-length"]);
      if (head?.status === 200 && bytes > 0 && bytes <= MAX_VIDEO_BYTES) return { ...item, fileUrl: url };
    }
    throw fail("This NASA video is too large for the app. Choose a shorter one.");
  },
};

const clients = { pexels, pixabay, nasa };
const checked = (source, kind, key) => {
  if (!clients[source]) throw fail("Unknown source");
  if (!KINDS.includes(kind)) throw fail("Choose photos or videos");
  if (SOURCES[source].needsKey && !key) throw fail(`Add your free ${SOURCES[source].label} API key first.`);
  return clients[source];
};

/** One page of results: `{ items, more }`. `fresh` skips the 24-hour memory. */
const search = async ({ source, kind, q, page = 1, key = "", fresh = false }) => {
  const client = checked(source, kind, key);
  const words = text(q, 100);
  if (!words) throw fail("Type what you are looking for");
  const found = await client.search({ kind, q: words, page: Math.min(50, Math.max(1, Math.floor(Number(page)) || 1)), key, fresh });
  return { ...found, items: found.items.filter((item) => item && item.preview && (item.fileUrl || item.files)) };
};

/** One item by its id, asked from the source itself: file addresses are never taken from the browser. */
const find = async ({ source, kind, id, key = "" }) => {
  const client = checked(source, kind, key);
  if (!(source === "nasa" ? /^[^/\\?#]{1,150}$/ : /^\d{1,15}$/).test(String(id || ""))) throw fail("Unknown item");
  const item = await client.find({ kind, id: String(id), key });
  if (!item || item.kind !== kind || !item.fileUrl) throw fail("This one cannot be used. Choose another.", 404);
  return item;
};

/** The credit under the post. */
const creditFor = (item) => {
  const { label } = SOURCES[item.source];
  const who = item.source === "nasa" ? (item.author && !/^nasa$/i.test(item.author) && !/national aeronautics/i.test(item.author) ? item.author : "NASA") : [item.author, label].filter(Boolean).join(" / ");
  return `${item.kind === "video" ? "🎥" : "📷"} ${who}\n${item.pageUrl}`;
};

/** Short fixed name for an item (createdBy has room for 32 characters). */
const refFor = ({ source, kind, id }) => `free:${crypto.createHash("sha1").update(`${source}:${kind}:${id}`).digest("hex").slice(0, 26)}`;

module.exports = { SOURCES, KINDS, search, find, creditFor, refFor, pickVideo, clearCache: () => cache.clear() };
