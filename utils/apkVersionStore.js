// Every Android APK the admin uploaded, one row per version, so users can pick
// which version to install (web → Download app). The latest one is also the
// Connect row's apkUrl / appVersion, which Android apps auto-update to.
const path = require("path");
const { prisma } = require("./db");

// Letters, digits, dot, dash, underscore, e.g. 2.1.8 or 2.2.0-beta1
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/;

let tableReady = null;

// Live databases are not migrated automatically; create the table on first use.
// Matches what `prisma db push` generates for the ApkVersion model.
const ensureTable = () => {
  if (!tableReady) {
    tableReady = prisma
      .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`apkversions\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`version\` VARCHAR(64) NOT NULL,
        \`fileName\` VARCHAR(191) NOT NULL,
        \`url\` TEXT NOT NULL,
        \`size\` INTEGER NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL,
        UNIQUE INDEX \`apkversions_version_key\`(\`version\`),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
      .catch((error) => {
        tableReady = null;
        throw error;
      });
  }
  return tableReady;
};

const cleanVersion = (value) => String(value || "").trim().replace(/^v(?=\d)/i, "");
const isValidVersion = (value) => VERSION_PATTERN.test(cleanVersion(value));
const apkFileName = (version) => `connect-app-${cleanVersion(version)}.apk`;

// 2.10.0 > 2.9.1; numeric parts compare as numbers, the rest as text
const compareVersions = (a, b) => {
  const pa = String(a).split(/[.-]/);
  const pb = String(b).split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    const diff = !Number.isNaN(nx) && !Number.isNaN(ny) ? nx - ny : x.localeCompare(y);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
};

// Same row connectController reads and updates
const findCurrentConnect = () => prisma.connect.findFirst({ orderBy: { updatedAt: "desc" } });

// The APK set before versions were kept becomes the first listed version
let backfilled = false;
const backfillCurrent = async () => {
  if (backfilled) return;
  const count = await prisma.apkVersion.count();
  if (!count) {
    const connect = await findCurrentConnect();
    const url = String(connect?.apkUrl || "").trim();
    if (url) {
      const version = isValidVersion(connect.appVersion) ? cleanVersion(connect.appVersion) : "current";
      let fileName = "";
      try {
        fileName = decodeURIComponent(path.basename(new URL(url).pathname));
      } catch (_) {}
      await prisma.apkVersion
        .create({ data: { version, url, fileName: (fileName || apkFileName(version)).slice(0, 191) } })
        .catch(() => {});
    }
  }
  backfilled = true;
};

const prepare = async () => {
  await ensureTable();
  await backfillCurrent();
};

/** All versions, newest first; `latest` marks the one apps update to. */
const listApkVersions = async () => {
  await prepare();
  const [rows, connect] = await Promise.all([prisma.apkVersion.findMany(), findCurrentConnect()]);
  return rows
    .sort((a, b) => compareVersions(b.version, a.version))
    .map((row) => ({ ...row, latest: Boolean(connect?.apkUrl) && row.url === connect.apkUrl }));
};

const getApkVersion = async (id) => {
  await prepare();
  return prisma.apkVersion.findUnique({ where: { id: String(id) } });
};

/** Adds a version, or replaces the file of an existing one. Returns { row, replaced }. */
const saveApkVersion = async ({ version, url, fileName, size }) => {
  await prepare();
  const clean = cleanVersion(version);
  const replaced = await prisma.apkVersion.findUnique({ where: { version: clean } });
  const data = { url, fileName: String(fileName || apkFileName(clean)).slice(0, 191), size: size ? Number(size) : null };
  const row = await prisma.apkVersion.upsert({
    where: { version: clean },
    update: data,
    create: { version: clean, ...data },
  });
  return { row, replaced };
};

const deleteApkVersion = async (id) => {
  await prepare();
  return prisma.apkVersion.delete({ where: { id: String(id) } });
};

module.exports = {
  VERSION_PATTERN,
  cleanVersion,
  isValidVersion,
  apkFileName,
  compareVersions,
  findCurrentConnect,
  listApkVersions,
  getApkVersion,
  saveApkVersion,
  deleteApkVersion,
};
