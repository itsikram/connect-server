// Quick Apps: shortcuts to other web apps/sites that the admin adds from the
// admin panel (Quick Apps page). They show as the "Quick apps" section at the
// top of the Menu page on the web and in the Expo app.
//
// Stored as one JSON list in the `quickappsettings` table. The table is
// created on first use and read with raw SQL, so live servers need neither a
// `prisma db push` nor a regenerated Prisma client.
const crypto = require("crypto");
const { prisma } = require("./db");

const CACHE_TTL_MS = 30000;
const MAX_APPS = 50;
const DEFAULT_COLOR = "#6366F1";
const DEFAULT_ICON = "globe";
const ID_PATTERN = /^[a-z0-9_-]{1,40}$/i;
const ICON_PATTERN = /^[a-z0-9-]{1,40}$/;
const COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

let cache = { at: 0, apps: null };
let tableReady = null;

const ensureTable = () => {
  if (!tableReady) {
    tableReady = prisma
      .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`quickappsettings\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`singletonKey\` VARCHAR(32) NOT NULL DEFAULT 'default',
        \`apps\` JSON NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL,
        UNIQUE INDEX \`quickappsettings_singletonKey_key\`(\`singletonKey\`),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
      .catch((error) => {
        tableReady = null;
        throw error;
      });
  }
  return tableReady;
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** A full http(s) address, or "" when the value is not one. */
const cleanWebUrl = (value, { httpsOnly = false } = {}) => {
  const text = String(value || "").trim();
  if (!text || text.length > 2048 || /\s/.test(text)) return "";
  try {
    const url = new URL(text);
    const okProtocol = httpsOnly ? url.protocol === "https:" : url.protocol === "https:" || url.protocol === "http:";
    return okProtocol && url.hostname ? url.toString() : "";
  } catch (_) {
    return "";
  }
};

/** A darker shade of a #RRGGBB colour, for the tile gradient end. */
const darken = (hex, amount = 0.28) => {
  const n = parseInt(hex.slice(1), 16);
  const channel = (shift) => Math.round(((n >> shift) & 255) * (1 - amount));
  return `#${[16, 8, 0].map((s) => channel(s).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
};

const newAppId = () => `qa_${crypto.randomBytes(6).toString("hex")}`;

/**
 * Cleans one app from the admin. With `strict`, a missing name or bad link
 * throws (admin saves); otherwise bad rows are dropped (reading stored data).
 */
const normalizeApp = (raw, { strict = false, index = 0 } = {}) => {
  const fail = (message) => {
    if (strict) throw httpError(400, `App ${index + 1}: ${message}`);
    return null;
  };
  if (!raw || typeof raw !== "object") return fail("is not valid.");
  const name = String(raw.name || "").trim().slice(0, 40);
  if (!name) return fail("needs a name.");
  const url = cleanWebUrl(raw.url);
  if (!url) return fail("needs a full link starting with https:// (or http://).");
  const icon = String(raw.icon || "").trim().toLowerCase().replace(/^fa[bsr]?\s+fa-|^fa-/, "");
  const color = COLOR_PATTERN.test(String(raw.color || "")) ? String(raw.color).toUpperCase() : DEFAULT_COLOR;
  return {
    id: ID_PATTERN.test(String(raw.id || "")) ? String(raw.id) : newAppId(),
    name,
    url,
    icon: ICON_PATTERN.test(icon) ? icon : DEFAULT_ICON,
    brand: raw.brand === true,
    imageUrl: cleanWebUrl(raw.imageUrl, { httpsOnly: true }),
    color,
    // "app": inside Connect (in-app browser on the phone app); "browser": the phone's browser
    openIn: raw.openIn === "browser" ? "browser" : "app",
    enabled: raw.enabled !== false,
  };
};

const normalizeApps = (list, { strict = false } = {}) => {
  if (!Array.isArray(list)) {
    if (strict) throw httpError(400, "apps must be a list.");
    return [];
  }
  if (strict && list.length > MAX_APPS) throw httpError(400, `You can add up to ${MAX_APPS} quick apps.`);
  const seen = new Set();
  return list
    .slice(0, MAX_APPS)
    .map((raw, index) => normalizeApp(raw, { strict, index }))
    .filter(Boolean)
    .map((app) => {
      // Keep ids unique so clients can key on them
      if (seen.has(app.id)) app.id = newAppId();
      seen.add(app.id);
      return app;
    });
};

const parseJson = (value) => {
  if (value == null) return [];
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch (_) {
      return [];
    }
  }
  return value;
};

/** Every quick app, in the admin's order (enabled and hidden). */
const loadQuickApps = async ({ fresh = false } = {}) => {
  if (!fresh && cache.apps && Date.now() - cache.at < CACHE_TTL_MS) return cache.apps;
  await ensureTable();
  const rows = await prisma.$queryRawUnsafe(
    "SELECT `apps` FROM `quickappsettings` WHERE `singletonKey` = 'default' LIMIT 1",
  );
  const apps = normalizeApps(parseJson(rows?.[0]?.apps));
  cache = { at: Date.now(), apps };
  return apps;
};

const saveQuickApps = async (list) => {
  const apps = normalizeApps(list, { strict: true });
  await ensureTable();
  await prisma.$executeRawUnsafe(
    "INSERT INTO `quickappsettings` (`id`, `singletonKey`, `apps`, `createdAt`, `updatedAt`) " +
      "VALUES (?, 'default', ?, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)) " +
      "ON DUPLICATE KEY UPDATE `apps` = VALUES(`apps`), `updatedAt` = CURRENT_TIMESTAMP(3)",
    newAppId(),
    JSON.stringify(apps),
  );
  cache = { at: Date.now(), apps };
  return apps;
};

/** What the web and Expo menus get: enabled apps only, with the tile gradient. */
const toPublicApps = (apps) =>
  apps
    .filter((app) => app.enabled)
    .map(({ enabled, color, ...app }) => ({ ...app, color, colors: [color, darken(color)] }));

module.exports = { loadQuickApps, saveQuickApps, toPublicApps, normalizeApps, MAX_APPS };
