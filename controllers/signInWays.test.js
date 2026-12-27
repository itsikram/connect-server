// The ways into an account (password, reset mail, Google, fingerprint, face)
// and what ends them. The stand-in database leaves secrets out of every row the
// way config/prisma.js does, so a query that forgets to ask for them fails here.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");

process.env.JWT_SECRET_KEY = "sign-in-ways-test-secret";

const SECRETS = ["password", "resetPasswordToken", "resetPasswordExpire"];
const db = { users: [], devices: [], faces: [], deleted: [], silenced: [] };
const read = (row, omit = {}) =>
  row ? Object.fromEntries(Object.entries({ ...row, _id: row.id }).filter(([key]) => !SECRETS.includes(key) || omit[key] === false)) : null;
const fits = (row, where) =>
  Object.entries(where).every(([key, rule]) => {
    if (rule === null || typeof rule !== "object" || rule instanceof Date) return row[key] === rule;
    if ("in" in rule) return rule.in.includes(row[key]);
    if ("gt" in rule) return row[key] > rule.gt;
    if ("not" in rule) return row[key] !== rule.not;
    throw new Error(`rule not known here: ${key}`);
  });
const prisma = {
  user: {
    findFirst: async ({ where, omit }) => read(db.users.find((row) => fits(row, where)), omit),
    findUnique: async ({ where, omit }) => read(db.users.find((row) => fits(row, where)), omit),
    findMany: async ({ where, omit }) => db.users.filter((row) => fits(row, where)).map((row) => read(row, omit)),
    create: async ({ data, omit }) => {
      const row = { password: null, googleId: null, resetPasswordToken: null, resetPasswordExpire: null, faceLoginEnabled: false, id: `new${db.users.length}`, ...data };
      db.users.push(row);
      return read(row, omit);
    },
    update: async ({ where, data, omit }) => read(Object.assign(db.users.find((row) => fits(row, where)), data), omit),
  },
  profile: {
    create: async ({ data }) => (db.created = { id: "newProfile", ...data }),
    findUnique: async ({ where }) => ({ id: where.id, _id: where.id }),
    updateMany: async ({ where, data }) => {
      assert.deepEqual(data, { deviceTokens: [], webPushSubscriptions: [], browserIds: [] });
      db.silenced.push(where.id);
      return { count: 1 };
    },
  },
  deviceCredential: { deleteMany: async ({ where }) => ({ count: (db.devices = db.devices.filter((row) => !fits(row, where))).length }) },
  faceEncoding: { deleteMany: async ({ where }) => ({ count: (db.faces = db.faces.filter((row) => !fits(row, where))).length }) },
};

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const mails = [];
stub("../utils/db", { prisma });
stub("../utils/deleteUserData", async (profileId) => db.deleted.push(profileId));
stub("../utils/officialConnect", { connectNewProfile: async () => {} });
stub("../utils/sendEmailNotification", async (to, subject, text) => mails.push({ to, subject, text }));

const auth = require("./authControllers");
const { signSession } = require("../utils/sessionToken");
const signIns = require("../utils/signIns");

const call = (handler, { body = {}, params = {}, token, user } = {}) =>
  new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(answer) { resolve({ status: this.statusCode, body: answer }); return this; },
    };
    const req = { body, params, headers: { authorization: token }, profile: user && { _id: user.profile, user: read(user) } };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });

const PASSWORD = "Old-password-1";
const addUser = async (name, data = {}) => {
  const row = {
    id: `user-${name}`, firstName: name, surname: "Test", email: `${name}@example.com`, profile: `profile-${name}`, googleId: null,
    password: await bcrypt.hash(PASSWORD, 4), faceLoginEnabled: true, resetPasswordToken: null, resetPasswordExpire: null, ...data,
  };
  db.users.push(row);
  db.devices.push({ userId: row.id });
  db.faces.push({ profile: row.profile });
  return row;
};
const waysLeft = (user) => db.devices.filter((row) => row.userId === user.id).length + db.faces.filter((row) => row.profile === user.profile).length;

let google = null;
OAuth2Client.prototype.verifyIdToken = async () => ({ getPayload: () => google });
const withGoogle = (payload) => {
  google = { email_verified: true, name: "G Test", ...payload };
  return call(auth.googleSignIn, { body: { idToken: "token" } });
};
const resetLink = async (user) => {
  mails.length = 0;
  assert.equal((await call(auth.forgotPassword, { body: { email: user.email } })).status, 200);
  return mails[0].text.match(/reset-password\/([0-9a-f]+)/)[1];
};
const reset = (token, password) => call(auth.resetPassword, { params: { token }, body: { password, confirmPassword: password } });

test.beforeEach((t) => {
  for (const name of ["log", "error"]) t.mock.method(console, name, () => {});
});

test("an unknown address and a wrong password get the same answer", async () => {
  const user = await addUser("same");
  const wrong = await call(auth.login, { body: { email: user.email, password: "nope-nope" } });
  const unknown = await call(auth.login, { body: { email: "nobody@example.com", password: "nope-nope" } });
  assert.equal(wrong.status, 404, "401 would sign the app out of the account it is using");
  assert.deepEqual(unknown, wrong);
  assert.equal((await call(auth.login, { body: { email: user.email, password: PASSWORD } })).status, 202);
});

test("the first Google sign-in turns off what was set up before the address was proven", async () => {
  const user = await addUser("prepared");
  mails.length = 0;
  const { status, body } = await withGoogle({ sub: "google-1", email: user.email });
  assert.equal(status, 202, JSON.stringify(body));
  assert.equal(body.user_id, user.id);
  assert.equal(user.password, null);
  assert.equal(user.googleId, "google-1");
  assert.equal(waysLeft(user), 0);
  assert.equal(mails[0].to, user.email);
  // From now on it is just a sign-in.
  assert.equal((await withGoogle({ sub: "google-1", email: user.email })).status, 202);
  assert.equal(mails.length, 1);
});

test("a password that came from a reset mail stays when Google is linked", async () => {
  const user = await addUser("proven");
  assert.equal((await reset(await resetLink(user), "New-password-2")).status, 200);
  const proven = user.password;
  db.devices.push({ userId: user.id });
  assert.equal((await withGoogle({ sub: "google-2", email: user.email })).status, 202);
  assert.equal(user.password, proven);
  assert.equal(waysLeft(user), 1);
  assert.equal(user.googleId, "google-2");
});

test("asking for another reset mail keeps the mark, and the new link works once", async () => {
  const user = await addUser("again");
  await reset(await resetLink(user), "New-password-2");
  const link = await resetLink(user);
  assert.ok(user.resetPasswordToken.startsWith(`${signIns.EMAIL_PROVEN}:`));
  assert.equal(user.resetPasswordToken.includes(link), false, "only a hash is stored");
  assert.equal((await reset(link, "New-password-3")).status, 200);
  assert.equal((await reset(link, "New-password-4")).status, 400);
  assert.equal(user.resetPasswordToken, signIns.EMAIL_PROVEN);
});

test("a reset by mail ends every other way in", async () => {
  const user = await addUser("ended", { googleId: "thief" });
  const done = await reset(await resetLink(user), "New-password-2");
  assert.equal(waysLeft(user), 0);
  assert.equal(user.faceLoginEnabled, false);
  assert.equal(user.googleId, null);
  assert.match(done.body.message, /this e-mail address and your new password/);
  assert.ok(db.silenced.includes(user.profile), "no more messages to the other phones");
});

test("a changed password stops the messages to other phones when this one registers again", async () => {
  const user = await addUser("changed");
  const change = (from, to, pushAgain) => call(auth.changePass, { user, token: signSession(user), body: { currentPassword: from, newPassword: to, confirmPassword: to, pushAgain } });
  assert.equal((await change(PASSWORD, "New-password-2")).status, 200);
  assert.equal(db.silenced.includes(user.profile), false, "an older app would hear nothing until its next start");
  assert.equal((await change("New-password-2", "New-password-3", true)).status, 200);
  assert.ok(db.silenced.includes(user.profile));
});

test("a look-alike address that came first does not hide the account", async () => {
  await addUser("jose", { id: "accent", email: "jos\u00e9@example.com" });
  const user = await addUser("jose", { email: "jose@example.com" });
  const findMany = prisma.user.findMany;
  // MySQL's comparison: both rows, the older one first
  prisma.user.findMany = async (query) => (query.where.email ? db.users.filter((row) => /^jos.@example.com$/.test(row.email)).map((row) => read(row, query.omit)) : findMany(query));
  const { status, body } = await call(auth.login, { body: { email: "jose@example.com", password: PASSWORD } });
  prisma.user.findMany = findMany;
  assert.equal(status, 202);
  assert.equal(body.user_id, user.id);
});

test("a new Google account takes its picture only from Google", async () => {
  google = { email_verified: true, sub: "google-new", email: "fresh@example.com" };
  const photo = "https://elsewhere.example/x.png";
  await call(auth.googleSignIn, { body: { idToken: "token", photo, name: { a: 1 }, givenName: ["x"] } });
  assert.equal(db.created.profilePic, null);
  assert.equal(db.created.fullName, "fresh");
});

test("Google: an unverified address or another linked account is refused", async () => {
  const user = await addUser("linked", { googleId: "google-3" });
  assert.equal((await withGoogle({ sub: "google-4", email: user.email })).status, 401);
  for (const verified of [false, undefined, "true"]) {
    assert.equal((await withGoogle({ sub: "google-3", email: user.email, email_verified: verified })).status, 401, String(verified));
  }
});

test("a row without the mark's column is an error, not an unproven address", () => {
  assert.throws(() => signIns.isEmailProven({ id: "x", password: "hash" }), /WITH_SIGN_INS/);
  assert.equal(signIns.isEmailProven(null), false);
  assert.equal(signIns.isEmailProven({ resetPasswordToken: "a".repeat(64) }), false);
});

test("moving or deleting the account needs the password or a sign-in just now", async () => {
  const user = await addUser("owner");
  const old = signSession(user, { startedAt: Date.now() - 3600 * 1000 });
  const move = (token, currentPassword) => call(auth.changeEmail, { user, token, body: { email: "moved@example.com", currentPassword } });

  const missing = await move(old);
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "password_required");
  assert.equal(missing.body.hasPassword, true);
  assert.equal((await move(signSession(user), "wrong")).body.code, "wrong_password", "a wrong password is never overlooked");
  assert.equal(user.email, "owner@example.com");

  const moved = await move(old, PASSWORD);
  assert.equal(moved.status, 200);
  assert.equal(user.email, "moved@example.com");
  // It stays the same old sign-in.
  assert.equal(jwt.decode(moved.body.accessToken).st, jwt.decode(old).st);

  assert.equal((await call(auth.deleteAccount, { user, token: old })).status, 400);
  assert.deepEqual(db.deleted, []);
  assert.equal((await call(auth.deleteAccount, { user, token: signSession(user) })).status, 200);
  assert.deepEqual(db.deleted, [user.profile]);
  assert.equal(db.devices.some((row) => row.userId === user.id), false);
});

test("a fingerprint or face sign-in does not show that the owner is there", async () => {
  const user = await addUser("finger");
  for (const by of ["device", "face"]) {
    const token = signSession(user, { by });
    const move = (body) => call(auth.changeEmail, { user, token, body: { email: "taken@example.com", ...body } });
    assert.equal((await move({})).body.code, "password_required");
    assert.equal((await call(auth.deleteAccount, { user, token })).status, 400);
    // Neither renewing the token nor moving the address loses the mark.
    const { renewSession } = require("../utils/sessionToken");
    assert.equal(jwt.decode(renewSession(jwt.decode(token), user)).by, by);
    const moved = await move({ currentPassword: PASSWORD });
    assert.equal(jwt.decode(moved.body.accessToken).by, by);
    user.email = "finger@example.com";
  }
  assert.equal("by" in jwt.decode(signSession(user)), false);
});

test("a changed address is not proven any more", async () => {
  const user = await addUser("mover");
  await reset(await resetLink(user), PASSWORD);
  await call(auth.changeEmail, { user, token: signSession(user), body: { email: "elsewhere@example.com" } });
  assert.equal(user.resetPasswordToken, null);
});

test("the known-device token for the face is no login and ends with the password", async () => {
  const user = await addUser("face");
  const token = signIns.signFaceDevice({ ...user, _id: user.id });
  assert.deepEqual(await signIns.faceDeviceProfiles([token, "junk", null, {}]), [user.profile]);
  assert.equal(jwt.decode(token).user_id, undefined);
  user.password = await bcrypt.hash("New-password-2", 4);
  assert.deepEqual(await signIns.faceDeviceProfiles([token]), []);
  assert.deepEqual(await signIns.faceDeviceProfiles([signSession(user)]), []);
  assert.equal(signIns.signFaceDevice({ ...user, faceLoginEnabled: false }), undefined);
});
