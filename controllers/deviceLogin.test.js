const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET_KEY = "device-login-test-secret";

// ── In-memory stand-in for the tables device sign-in touches ──
const db = { devices: [], users: new Map() };
let nextId = 1;
const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) =>
    value && typeof value === "object" && Array.isArray(value.in) ? value.in.includes(row[key]) : row[key] === value,
  );
const prisma = {
  $executeRawUnsafe: async () => 0,
  faceEncoding: { deleteMany: async () => ({ count: 0 }) },
  deviceCredential: {
    upsert: async ({ where, update, create }) => {
      const key = where.userId_deviceId;
      let row = db.devices.find((item) => item.userId === key.userId && item.deviceId === key.deviceId);
      if (row) Object.assign(row, update);
      else {
        row = { id: `dc${nextId++}`, createdAt: new Date(Date.now() + nextId), ...create };
        db.devices.push(row);
      }
      return { id: row.id };
    },
    findMany: async ({ where }) =>
      db.devices.filter((row) => matches(row, where)).sort((a, b) => b.createdAt - a.createdAt),
    findUnique: async ({ where }) => db.devices.find((row) => row.id === where.id) || null,
    update: async ({ where, data }) => Object.assign(db.devices.find((row) => row.id === where.id), data),
    deleteMany: async ({ where }) => {
      const before = db.devices.length;
      db.devices = db.devices.filter((row) => !matches(row, where));
      return { count: before - db.devices.length };
    },
  },
  user: {
    findUnique: async ({ where }) => db.users.get(where.id) || null,
    findFirst: async ({ where }) => [...db.users.values()].find((user) => user.profile === where.profile) || null,
    update: async ({ where, data }) => Object.assign(db.users.get(where.id), data),
  },
  profile: {
    findUnique: async ({ where }) => ({ id: where.id, _id: where.id }),
  },
};

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
stub("../utils/db", { prisma });
stub("../utils/deleteUserData", async () => {});
stub("../utils/sendEmailNotification", async () => {});

const bcrypt = require("bcryptjs");
const { deviceEnroll, deviceLogin, deviceRemove, changePass } = require("./authControllers");

const call = (handler, req) =>
  new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });

const addAccount = (n) => {
  const user = { id: `user${n}`, _id: `user${n}`, firstName: `First${n}`, surname: "S", profile: `profile${n}`, password: bcrypt.hashSync("old-pass", 4) };
  db.users.set(user.id, user);
  return { profile: { _id: user.profile, user: { _id: user.id } } };
};
const alice = addAccount(1);
const bob = addAccount(2);
const deviceId = "a1b2c3d4e5f6a7b8c9d0e1f2";

test("enroll needs a valid device id", async () => {
  const bad = await call(deviceEnroll, { ...alice, body: { deviceId: "short" } });
  assert.equal(bad.status, 400);
});

test("an enrolled device signs in to its own account; the secret is not stored", async () => {
  const enrolled = await call(deviceEnroll, { ...alice, body: { deviceId, deviceName: "Pixel 8", platform: "android" } });
  assert.equal(enrolled.status, 201);
  const { credentialId, secret } = enrolled.body;
  assert.ok(credentialId && secret.length >= 40);
  assert.ok(!JSON.stringify(db.devices).includes(secret), "only the hash is kept");

  const login = await call(deviceLogin, { body: { credentialId, secret } });
  assert.equal(login.status, 202);
  assert.equal(login.body.user_id, "user1");
  assert.equal(jwt.verify(login.body.accessToken, process.env.JWT_SECRET_KEY).user_id, "user1");
  assert.ok(db.devices.find((row) => row.id === credentialId).lastUsedAt);
});

test("a wrong or malformed secret is refused", async () => {
  const { body } = await call(deviceEnroll, { ...bob, body: { deviceId } });
  for (const secret of [`${body.secret.slice(0, -1)}${body.secret.endsWith("A") ? "B" : "A"}`, "", null, "x".repeat(500)]) {
    const login = await call(deviceLogin, { body: { credentialId: body.credentialId, secret } });
    assert.equal(login.status, 401);
    assert.equal(login.body.code, "device_not_recognized");
  }
  const otherId = await call(deviceLogin, { body: { credentialId: "nope", secret: body.secret } });
  assert.equal(otherId.status, 401);
});

test("re-enrolling the same device replaces its old secret", async () => {
  const first = await call(deviceEnroll, { ...alice, body: { deviceId: "zzzzzzzzzzzzzzzz1" } });
  const second = await call(deviceEnroll, { ...alice, body: { deviceId: "zzzzzzzzzzzzzzzz1" } });
  assert.equal(first.body.credentialId, second.body.credentialId);
  assert.equal((await call(deviceLogin, { body: first.body })).status, 401);
  assert.equal((await call(deviceLogin, { body: second.body })).status, 202);
});

test("removing a device only touches the caller's own devices", async () => {
  const mine = await call(deviceEnroll, { ...bob, body: { deviceId: "bbbbbbbbbbbbbbbbbb" } });
  const foreign = await call(deviceRemove, { ...alice, body: { credentialId: mine.body.credentialId } });
  assert.equal(foreign.body.removed, 0);
  assert.equal((await call(deviceLogin, { body: mine.body })).status, 202);
  const own = await call(deviceRemove, { ...bob, body: { credentialId: mine.body.credentialId } });
  assert.equal(own.body.removed, 1);
  assert.equal((await call(deviceLogin, { body: mine.body })).status, 401);
});

test("changing the password revokes every device of that account", async () => {
  const enrolled = await call(deviceEnroll, { ...alice, body: { deviceId: "cccccccccccccccccc" } });
  const bobDevice = await call(deviceEnroll, { ...bob, body: { deviceId: "dddddddddddddddddd" } });
  const changed = await call(changePass, {
    ...alice,
    headers: {},
    body: { currentPassword: "old-pass", newPassword: "new-pass", confirmPassword: "new-pass" },
  });
  assert.equal(changed.status, 200);
  assert.equal((await call(deviceLogin, { body: enrolled.body })).status, 401);
  assert.equal((await call(deviceLogin, { body: bobDevice.body })).status, 202, "other accounts keep theirs");
});
