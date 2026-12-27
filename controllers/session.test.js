// Account switcher: renewing a stored account's token, the switcher's summary,
// and telling a device which of its accounts a push is for.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET_KEY = "session-test-secret";

const users = new Map();
const profiles = new Map();
const unread = { message: {}, notification: {} };
const writes = [];
const counter = (name) => ({
  count: async ({ where }) => {
    assert.equal(where.isSeen, false);
    return unread[name][where.receiverId] || 0;
  },
});
const prisma = {
  message: counter("message"),
  notification: counter("notification"),
  user: {
    findUnique: async ({ where }) => users.get(where.id) || null,
    updateMany: async (args) => writes.push(["user", args]),
  },
  profile: {
    findFirst: async ({ where }) => {
      const keys = where.OR ? where.OR.map((rule) => rule.id || rule.user) : [where.user];
      const row = [...profiles.values()].find((item) => keys.includes(item.id) || keys.includes(item.user));
      return row ? { ...row } : null;
    },
    findUnique: async ({ where }) => profiles.get(where.id) || null,
    update: async (args) => writes.push(["profile", args]),
  },
};

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
stub("../utils/db", {
  prisma,
  jsonArray: (value) => (Array.isArray(value) ? value : []),
  editProfileJsonArray: async () => {},
  toId: String,
  populated: (row) => Object.assign(row, { user: users.get(row.user) }),
  pluck: (rows, key) => (rows || []).map((row) => row[key]),
});
stub("../utils/cache", { wrap: (_key, _ttl, _tags, load) => load() });
stub("../sockets/presence", { isProfileFocused: () => false });
stub("../utils/pushImage", { resolvePushImageUrl: () => "", lookupSenderImage: async () => "" });
stub("../utils/ringtone", {
  getIncomingCallAlertForProfile: async () => ({ id: 2, channelId: "ring", iosSound: "r", soundName: "r" }),
});
const sentWeb = [];
const webPushPath = require.resolve("web-push");
require.cache[webPushPath] = {
  id: webPushPath, filename: webPushPath, loaded: true,
  exports: { setVapidDetails() {}, sendNotification: async (_sub, body) => sentWeb.push(JSON.parse(body)) },
};
process.env.VAPID_PUBLIC_KEY = "public";
process.env.VAPID_PRIVATE_KEY = "private";
const sentFcm = [];
const adminPath = require.resolve("firebase-admin");
require.cache[adminPath] = {
  id: adminPath, filename: adminPath, loaded: true,
  exports: {
    apps: [{}],
    messaging: () => ({
      sendEachForMulticast: async (message) => {
        sentFcm.push(message);
        return { successCount: message.tokens.length, failureCount: 0, responses: message.tokens.map(() => ({ success: true })) };
      },
    }),
  },
};

const { signSession, renewSession, keepForAMoment, isBeingReplaced, MAX_SESSION_MS } = require("../utils/sessionToken");
const { getSession, renewSession: renewHandler } = require("./sessionController");
const isAuth = require("../middlewares/isAuth");

const addAccount = (n) => {
  const user = { id: `user${n}`, _id: `user${n}`, firstName: `First${n}`, surname: "S", profile: `profile${n}`, password: `hash${n}` };
  users.set(user.id, user);
  profiles.set(user.profile, {
    id: user.profile, _id: user.profile, user: user.id, username: `name${n}`, fullName: `First${n} S`,
    profilePic: `https://img/${n}.jpg`, deviceTokens: ["shared-phone-token"],
    webPushSubscriptions: [{ endpoint: "https://fcm.googleapis.com/fcm/send/1", keys: { p256dh: "a", auth: "b" } }],
  });
  return user;
};
const ann = addAccount(1);
const bob = addAccount(2);

// Runs isAuth and then the handler, like the route does.
const call = (handler, token, query = {}) =>
  new Promise((resolve, reject) => {
    const req = { headers: { authorization: token }, query, body: {} };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    const next = (error) => (error ? reject(error) : Promise.resolve(handler(req, res, reject)).catch(reject));
    Promise.resolve(isAuth(req, res, next)).catch(reject);
  });
const verify = (token) => jwt.verify(token, process.env.JWT_SECRET_KEY);

test("a login token still identifies the user and says nothing about the password", () => {
  const payload = verify(signSession(ann));
  assert.equal(payload.user_id, "user1");
  assert.ok(!JSON.stringify(payload).includes("hash1"));
  assert.ok(Math.abs(payload.exp - payload.iat - 30 * 24 * 3600) < 5);
  const short = verify(signSession(ann, { expiresIn: "5d" }));
  assert.ok(Math.abs(short.exp - short.iat - 5 * 24 * 3600) < 5);
});

test("the summary is the token's own account, with its own unread counts", async () => {
  unread.message = { profile1: 3, profile2: 9 };
  unread.notification = { profile1: 1, profile2: 8 };
  const { status, body } = await call(getSession, signSession(ann));
  assert.equal(status, 200);
  assert.deepEqual(body.account, {
    userId: "user1", profileId: "profile1", firstName: "First1", surname: "S", name: "First1 S",
    username: "name1", profilePic: "https://img/1.jpg", unreadMessages: 3, unseenNotifications: 1,
  });
  assert.equal((await call(getSession, "not-a-token")).status, 401);
});

test("renewing keeps the original sign-in time and starts a new 30 days", async () => {
  const startedAt = Date.now() - 20 * 24 * 3600 * 1000;
  const { status, body } = await call(renewHandler, signSession(ann, { startedAt, expiresIn: "1d" }));
  assert.equal(status, 200);
  const renewed = verify(body.accessToken);
  assert.equal(renewed.user_id, "user1");
  assert.equal(renewed.st, startedAt);
  assert.ok(renewed.exp - Date.now() / 1000 > 29 * 24 * 3600);
});

test("a password change ends every older token at once", async () => {
  const token = signSession(bob);
  const before = users.get("user2").password;
  users.set("user2", { ...bob, password: "new-hash" });
  assert.equal((await call(renewHandler, token)).status, 401);
  assert.equal((await call(getSession, token)).status, 401);
  assert.equal(await isAuth.profileForToken(token), null);
  assert.equal(renewSession(verify(token), users.get("user2")), null);
  assert.equal((await call(getSession, signSession(users.get("user2")))).status, 200);
  users.set("user2", { ...bob, password: before });
  assert.ok((await call(renewHandler, token)).body.accessToken);
});

test("the token that is just being replaced works a moment longer, others don't", async () => {
  const own = signSession(bob);
  const stolen = signSession(bob, { startedAt: Date.now() - 1000 });
  users.set("user2", { ...bob, password: "new-hash" });
  keepForAMoment(own);
  assert.equal((await call(getSession, own)).status, 200);
  assert.equal((await call(getSession, stolen)).status, 401);
  assert.equal(isBeingReplaced(own, Date.now() + 60 * 1000), false);
  assert.equal((await call(renewHandler, own)).body.accessToken, null);
  users.set("user2", bob);
});

test("the hash is not in the request, and a token is never made without it", async () => {
  const profile = await isAuth.profileForToken(signSession(ann));
  assert.equal("password" in profile.user, false);
  assert.throws(() => signSession({ id: "user1" }), /WITH_PASSWORD/);
});

test("no renewal for old-style tokens, other users, or after the longest session", () => {
  const legacy = jwt.sign({ user_id: "user1" }, process.env.JWT_SECRET_KEY, { expiresIn: "30d" });
  assert.equal(renewSession(verify(legacy), ann), null);
  assert.equal(renewSession(verify(signSession(ann)), bob), null);
  const started = Date.now() - MAX_SESSION_MS - 1000;
  assert.equal(renewSession(verify(signSession(ann, { startedAt: started })), ann), null);
  assert.equal(renewSession(null, ann), null);
});

test("a request for an account that is not in front doesn't make it look active", async () => {
  // Its own account: presence is written at most once a minute per profile.
  const cat = addAccount(3);
  writes.length = 0;
  await call(getSession, signSession(cat), { accountSync: "1" });
  assert.equal(writes.length, 0);
  await call(getSession, signSession(cat));
  assert.deepEqual(writes.map(([table]) => table), ["profile", "user"]);
});

test("every push says which account it is for", async () => {
  const push = require("../utils/pushNotifications");
  const { sendWebPushToProfile } = require("../utils/webPush");

  await push.sendPushToProfile("user2", { title: "Hi", body: "x", data: { type: "connect_request" } });
  await push.sendPushToProfile("profile2", { title: "Call", data: { type: "incoming_call", callerId: "c", channelName: "ch" } });
  await push.sendDataPushToProfile("profile2", { type: "speak_message" });
  await push.sendChatMessageDataPush("profile2", {
    senderId: "profile1", room: "r", senderName: "Ann", connectProfile: {}, updatedMessage: { _id: "m1", message: "hello" },
  });
  assert.equal(sentFcm.length, 4);
  for (const message of sentFcm) {
    assert.equal(message.data.accountId, "profile2", message.data.type);
    assert.deepEqual(message.tokens, ["shared-phone-token"]);
  }
  assert.equal(sentFcm[1].data.ringtoneId, "2", "the call keeps its ringtone");
  assert.equal(sentFcm[1].data.callerId, "c");

  await sendWebPushToProfile("profile2", { title: "Hi", type: "chat", link: "/message/1", data: { senderId: "profile1" } });
  assert.equal(sentWeb[0].data.accountId, "profile2");
  assert.equal(sentWeb[0].data.senderId, "profile1");
});
