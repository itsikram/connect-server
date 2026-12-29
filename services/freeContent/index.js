// Free content for the feed: search, copy into our own storage, caption, and
// post what the admin approved through the day. The items live in the AI
// Content Studio's library, so editing, publishing and taking down are its own.
const { prisma } = require("../../utils/db");
const store = require("../../utils/aiStudioStore");
const sources = require("./sources");
const { writeCaption } = require("./caption");
const { normalizeSchedule, isDue } = require("./schedule");

const MAX_AT_ONCE = 24;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const studio = () => require("../aiStudioService"); // it needs this file too

const ENV_KEYS = { pexels: "PEXELS_API_KEY", pixabay: "PIXABAY_API_KEY" };
const keyFor = (saved, source) => saved.keys?.[source] || String(process.env[ENV_KEYS[source]] || "").trim();

const settingsForAdmin = async () => {
  const saved = await store.loadFreeContent();
  const list = Object.entries(sources.SOURCES).map(([id, { label, needsKey }]) => {
    const key = needsKey ? keyFor(saved, id) : "";
    return { id, label, needsKey, ready: !needsKey || Boolean(key), keyHint: key ? `…${key.slice(-4)}` : "", savedHere: Boolean(saved.keys?.[id]) };
  });
  const waiting = await prisma.aIStudioItem.count({ where: { status: "scheduled" } });
  return { sources: list, schedule: normalizeSchedule(saved.schedule), language: saved.language || "Bangla", waiting };
};

const saveSettings = async (body = {}) => {
  const saved = await store.loadFreeContent({ fresh: true });
  const keys = { ...saved.keys };
  for (const source of Object.keys(ENV_KEYS)) {
    const typed = String(body.keys?.[source] || "").trim();
    if (typed && !/^[\w-]{10,200}$/.test(typed)) throw fail(`That does not look like a ${sources.SOURCES[source].label} API key.`);
    if (typed) keys[source] = typed;
    else if (Array.isArray(body.clearKeys) && body.clearKeys.includes(source)) delete keys[source];
  }
  await store.saveFreeContent({
    keys,
    schedule: normalizeSchedule({ ...saved.schedule, ...(body.schedule || {}) }),
    language: typeof body.language === "string" && body.language.trim() ? body.language.trim().slice(0, 40) : saved.language || "Bangla",
  });
  return settingsForAdmin();
};

const testKey = async (source, typed) => {
  const key = String(typed || "").trim() || keyFor(await store.loadFreeContent(), source);
  await sources.search({ source, kind: "image", q: "nature", key, fresh: true });
  return { ok: true };
};

const search = async ({ source, kind, q, page }) => {
  const found = await sources.search({ source, kind, q, page, key: keyFor(await store.loadFreeContent(), source) });
  const refs = found.items.map(sources.refFor);
  // A deleted item counts too: what the admin threw away is not offered again
  const known = refs.length ? await prisma.aIStudioItem.findMany({ where: { createdBy: { in: refs }, status: { not: "failed" } }, select: { createdBy: true } }) : [];
  const taken = new Set(known.map((row) => row.createdBy));
  return {
    more: found.more,
    items: found.items.map(({ files, fileUrl, poster, ...item }, index) => ({ ...item, description: item.description.slice(0, 300), added: taken.has(refs[index]) })),
  };
};

const ratioOf = ({ width, height }) => {
  if (!width || !height) return "1:1";
  const ratio = width / height;
  return ratio > 1.3 ? "16:9" : ratio > 0.9 ? "1:1" : ratio > 0.65 ? "4:5" : "9:16";
};

/** Puts chosen items in line. `schedule` approves them for posting by themselves. */
const importItems = async ({ items, schedule = false, authorProfile = "" } = {}) => {
  if (!Array.isArray(items) || !items.length) throw fail("Choose at least one photo or video");
  if (items.length > MAX_AT_ONCE) throw fail(`Choose at most ${MAX_AT_ONCE} at a time`);
  await store.ensureTables();
  const saved = await store.loadFreeContent();
  const created = [];
  let skipped = 0;
  for (const wanted of items) {
    const { source, kind } = wanted || {};
    const id = String(wanted?.id || "").slice(0, 150);
    if (!sources.SOURCES[source] || !sources.KINDS.includes(kind) || !id) throw fail("Unknown item");
    if (sources.SOURCES[source].needsKey && !keyFor(saved, source)) throw fail(`Add your free ${sources.SOURCES[source].label} API key first.`);
    const createdBy = sources.refFor({ source, kind, id });
    // One that failed may be tried again; the failed row makes room for it
    await prisma.aIStudioItem.updateMany({ where: { createdBy, status: "failed" }, data: { status: "deleted", createdBy: null } });
    if (await prisma.aIStudioItem.count({ where: { createdBy } })) {
      skipped += 1;
      continue;
    }
    created.push(await studio().createFreeItem({
      kind,
      createdBy,
      title: String(wanted.title || sources.SOURCES[source].label).slice(0, 120),
      author: authorProfile,
      options: { imported: true, source: "free-content", free: { source, id }, language: saved.language || "Bangla", scheduleWhenReady: schedule === true },
    }));
  }
  return { items: created, skipped };
};

/** Fetches one item; the studio's queue calls it and marks failures. */
const run = async (item, { update, persist }) => {
  const saved = await store.loadFreeContent();
  const { source, id } = item.options.free;
  await update({ stage: "finding the file" });
  const found = await sources.find({ source, kind: item.kind, id, key: keyFor(saved, source) });
  await update({ stage: "saving to storage", title: (found.title || item.title || "").slice(0, 180) });
  const media = {};
  if (item.kind === "video") {
    media.videoUrl = await persist({ sourceUrl: found.fileUrl, mimeType: "video/mp4", name: `${source}.mp4` });
    media.thumbnailUrl = found.poster ? await persist({ sourceUrl: found.poster, mimeType: "image/jpeg", name: `${source}-cover.jpg` }).catch(() => null) : null;
    if (!media.thumbnailUrl) media.thumbnailUrl = (await require("../../utils/generateThumbnail")(media.videoUrl).catch(() => null))?.secure_url || null;
  } else {
    const png = /\.png(?:\?|$)/i.test(found.fileUrl);
    media.images = [await persist({ sourceUrl: found.fileUrl, mimeType: png ? "image/png" : "image/jpeg", name: `${source}.${png ? "png" : "jpg"}` })];
  }
  await update({ stage: "writing caption" });
  const words = await writeCaption(found, { language: item.options.language });
  return update({
    ...media,
    // A post without an AI caption waits for the admin, also when it was approved
    status: item.options.scheduleWhenReady && !words.warning ? "scheduled" : "ready",
    stage: null,
    error: words.warning || null,
    caption: `${words.caption}\n\n${sources.creditFor(found)}`,
    hashtags: words.hashtags,
    writer: words.writer || null,
    writerModel: words.model || null,
    options: { ...item.options, category: words.category, aspectRatio: ratioOf(found), duration: found.duration, pageUrl: found.pageUrl },
  });
};

/** Moves a finished item in or out of the posting line. */
const setScheduled = async (item, on) => {
  const from = on ? "ready" : "scheduled";
  if (item.status !== from) throw fail(on ? "Only finished content can be put in line" : "This is not in line", 409);
  await prisma.aIStudioItem.updateMany({ where: { id: item.id, status: from }, data: { status: on ? "scheduled" : "ready" } });
  return studio().getItem(item.id, { refresh: false });
};

/** Every minute: posts the item that waits longest when a posting time has come. */
const postDue = async (now = Date.now()) => {
  const saved = await store.loadFreeContent({ fresh: true });
  if (!isDue(normalizeSchedule(saved.schedule), saved.lastPostedAt, now)) return null;
  const next = await prisma.aIStudioItem.findFirst({ where: { status: "scheduled" }, orderBy: { createdAt: "asc" } });
  if (!next) return null;
  // Whoever changes the status posts it, so two servers never post the same one
  const claim = await prisma.aIStudioItem.updateMany({ where: { id: next.id, status: "scheduled" }, data: { status: "ready" } });
  if (!claim.count) return null;
  await store.saveFreeContent({ lastPostedAt: new Date(now).toISOString() });
  try {
    return await studio().publishItem({ ...next, status: "ready" }, {});
  } catch (error) {
    await prisma.aIStudioItem.updateMany({ where: { id: next.id, status: "ready" }, data: { error: `Not posted: ${String(error?.message || error).slice(0, 300)}` } });
    throw error;
  }
};

module.exports = { settingsForAdmin, saveSettings, testKey, search, importItems, run, setScheduled, postDue };
