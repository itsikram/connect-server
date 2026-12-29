// Device sign-in ("Unlock with fingerprint / screen lock" in the app).
//
// A signed-in app enrolls its device: the server makes a random secret, keeps
// only its SHA-256 hash here and hands the secret to the app once. The app
// keeps it in the phone's secure storage (Android Keystore / iOS Keychain) and
// only reads it back after the phone's own lock (fingerprint, face, PIN or
// pattern) has been passed. Signing in with it returns a normal access token.
//
// Changing or resetting the password revokes every device of that account.
const crypto = require("crypto");
const { prisma } = require("./db");

const MAX_DEVICES_PER_USER = 10;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{40,64}$/;

// Live databases are not migrated automatically; create the table on first use.
// Matches what `prisma db push` generates for the DeviceCredential model.
let tableReady = null;
const ensureTable = () => {
  if (!tableReady) {
    tableReady = prisma
      .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`devicecredentials\` (
        \`id\` VARCHAR(32) NOT NULL,
        \`userId\` VARCHAR(32) NOT NULL,
        \`deviceId\` VARCHAR(64) NOT NULL,
        \`secretHash\` VARCHAR(64) NOT NULL,
        \`name\` VARCHAR(191) NULL,
        \`platform\` VARCHAR(16) NULL,
        \`lastUsedAt\` DATETIME(3) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        UNIQUE INDEX \`devicecredentials_userId_deviceId_key\`(\`userId\`, \`deviceId\`),
        INDEX \`devicecredentials_userId_idx\`(\`userId\`),
        PRIMARY KEY (\`id\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
      .catch((error) => {
        tableReady = null;
        throw error;
      });
  }
  return tableReady;
};

const hashSecret = (secret) => crypto.createHash("sha256").update(String(secret)).digest("hex");

const sameHash = (a, b) => {
  const left = Buffer.from(String(a || ""), "hex");
  const right = Buffer.from(String(b || ""), "hex");
  return left.length === 32 && right.length === 32 && crypto.timingSafeEqual(left, right);
};

const cleanText = (value, max) => {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, "").trim() : "";
  return text ? text.slice(0, max) : null;
};

const isValidDeviceId = (deviceId) => typeof deviceId === "string" && DEVICE_ID_PATTERN.test(deviceId);

/**
 * Creates (or replaces) this device's credential for the user.
 * Returns { id, secret }; the secret is never stored or returned again.
 */
async function enrollDevice({ userId, deviceId, name, platform }) {
  await ensureTable();
  const secret = crypto.randomBytes(32).toString("base64url");
  const secretHash = hashSecret(secret);
  const data = {
    secretHash,
    name: cleanText(name, 191),
    platform: cleanText(platform, 16),
    lastUsedAt: null,
  };
  const row = await prisma.deviceCredential.upsert({
    where: { userId_deviceId: { userId: String(userId), deviceId } },
    update: data,
    create: { userId: String(userId), deviceId, ...data },
    select: { id: true },
  });

  // Keep the newest devices only.
  const rows = await prisma.deviceCredential.findMany({
    where: { userId: String(userId) },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const stale = rows.slice(MAX_DEVICES_PER_USER).map((item) => item.id).filter((id) => id !== row.id);
  if (stale.length) await prisma.deviceCredential.deleteMany({ where: { id: { in: stale } } });

  return { id: row.id, secret };
}

/** Returns the user id the credential belongs to, or null. */
async function verifyDevice({ credentialId, secret }) {
  if (typeof credentialId !== "string" || !credentialId || credentialId.length > 32) return null;
  if (typeof secret !== "string" || !SECRET_PATTERN.test(secret)) return null;
  await ensureTable();
  const row = await prisma.deviceCredential.findUnique({ where: { id: credentialId } });
  if (!row || !sameHash(row.secretHash, hashSecret(secret))) return null;
  await prisma.deviceCredential
    .update({ where: { id: row.id }, data: { lastUsedAt: new Date() } })
    .catch(() => {});
  return row.userId;
}

async function removeDevice({ userId, credentialId, deviceId }) {
  await ensureTable();
  const where = { userId: String(userId) };
  if (typeof credentialId === "string" && credentialId) where.id = credentialId;
  else if (isValidDeviceId(deviceId)) where.deviceId = deviceId;
  else return 0;
  const { count } = await prisma.deviceCredential.deleteMany({ where });
  return count;
}

/** Signs every device of the account out of device sign-in. Throws when that could not be done. */
async function revokeAllDevices(userId) {
  if (!userId) return 0;
  try {
    const { count } = await prisma.deviceCredential.deleteMany({ where: { userId: String(userId) } });
    return count;
  } catch (error) {
    if (error?.code === "P2021") return 0; // no such table yet: nobody has enrolled a device
    throw error;
  }
}

module.exports = {
  enrollDevice,
  verifyDevice,
  removeDevice,
  revokeAllDevices,
  isValidDeviceId,
  hashSecret,
};
