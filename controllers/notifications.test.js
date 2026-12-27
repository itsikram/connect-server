// What a person may register, send to themselves and send to others with
// notifications. Run: node --test controllers/notifications.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { isValidId } = require("../utils/objectId");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
const EVE = "e".repeat(24);
const KEYS = { p256dh: "B".repeat(87), auth: "A".repeat(22) };
const CHROME = "https://fcm.googleapis.com/fcm/send/";

const profiles = new Map();
const connects = [];
const blocks = [];
const notices = [];
const pushes = [];
const emitted = [];
const either = (rows, where) => rows.filter((row) => where.OR.some((rule) => Object.entries(rule).every(([key, value]) => row[key] === value)));

const stub = (request, exports) => {
  const file = require.resolve(request);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub("../utils/db", {
  isValidId,
  jsonArray: (value) => (Array.isArray(value) ? value : []),
  prisma: {
    profile: {
      findUnique: async ({ where }) => structuredClone(profiles.get(where.id) || null),
      update: async ({ where, data }) => Object.assign(profiles.get(where.id), structuredClone(data)),
    },
    profileConnect: { count: async ({ where }) => either(connects, where).length },
    block: { findMany: async ({ where }) => either(blocks, where) },
    notification: {
      create: async ({ data }) => { notices.push(data); return { _id: "n1", ...data }; },
      findMany: async (query) => { notices.asked = query; return []; },
    },
  },
});
stub("../config/prisma", { isMySQLReady: () => true });
stub("../utils/pushNotifications", { sendPushToProfile: async (to, push) => { pushes.push({ to, ...push }); return { successCount: 1 }; } });
stub("../utils/notificationPrefs", { wantsPushForType: async () => true });
const ringing = [];
stub("../sockets/callingSocket", { relayCallStatus: (_io, me, status) => ringing.push({ from: me, ...status }) });
stub("../sockets/presence", { isProfileFocused: () => false });

const cache = require("../utils/cache");
const web = require("./webNotificationController");
const phone = require("./notificationController");

const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
const call = (handler, me, body = {}, query = {}) =>
  new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    const profile = { ...profiles.get(me), _id: me };
    Promise.resolve(handler({ body, query, params: {}, profile, app: { get: () => io } }, res, reject)).catch(reject);
  });

test.beforeEach(() => {
  cache.clear();
  for (const [id, name] of [[ANN, "Ann"], [BOB, "Bob"], [EVE, "Eve"]]) {
    profiles.set(id, { id, _id: id, fullName: name, profilePic: `https://img/${name}.jpg`, deviceTokens: [], webPushSubscriptions: [], browserIds: [{ browserId: `browser-${name}`, isActive: true }] });
  }
  connects.length = 0;
  connects.push({ profile: ANN, connect: BOB }, { profile: BOB, connect: ANN });
  for (const list of [blocks, notices, pushes, emitted]) list.length = 0;
});

const subscribe = (endpoint, extra = {}) =>
  call(web.subscribeWebPush, ANN, { profileId: BOB, browserId: `id-${endpoint.slice(-6)}`, userAgent: "Firefox", subscription: { endpoint, keys: KEYS }, ...extra });

test("a browser is registered for the signed-in person, once, and the ten newest stay", async () => {
  for (let i = 10; i < 23; i += 1) assert.equal((await subscribe(`${CHROME}${i}`)).status, 200);
  assert.equal((await subscribe(`${CHROME}15`)).status, 200, "the same browser again");
  const kept = profiles.get(ANN).webPushSubscriptions.map((sub) => sub.endpoint.slice(-2));
  assert.deepEqual(kept, ["13", "14", "16", "17", "18", "19", "20", "21", "22", "15"]);
  assert.deepEqual(profiles.get(BOB).webPushSubscriptions, []);
});

test("other addresses and odd values are refused", async () => {
  assert.equal((await subscribe("https://evil.test/x")).status, 400);
  for (const keys of [{ p256dh: { a: 1 }, auth: "a" }, { p256dh: "a", auth: "x".repeat(300) }, null]) {
    assert.equal((await subscribe(`${CHROME}1`, { subscription: { endpoint: `${CHROME}1`, keys } })).status, 400);
  }
  assert.deepEqual(profiles.get(ANN).webPushSubscriptions, []);
  for (const browserId of [[{}, {}], { a: 1 }, "x".repeat(101), 5]) {
    assert.equal((await call(web.registerBrowserId, ANN, { browserId })).status, 400);
  }
  await call(web.registerBrowserId, ANN, { browserId: "new", userAgent: "u".repeat(9000) });
  assert.equal(profiles.get(ANN).browserIds.at(-1).userAgent.length, 300);
  for (let i = 0; i < 30; i += 1) await call(web.registerBrowserId, ANN, { browserId: `more-${i}` });
  assert.equal(profiles.get(ANN).browserIds.length, 20);
});

const send = (from, to, notificationData) => call(web.sendNotificationToAllBrowsers, from, { profileId: to, notificationData });
const invite = (extra = {}) => ({
  title: "Connect", text: "Your account will be closed", icon: "https://evil.test/x.png", link: "/\\evil.test", type: "ludo_invite",
  data: { gameId: "g-1", playerCount: 4, inviterId: EVE, inviterName: "Eve", senderName: "Connect", ...extra },
});

test("the one notice to somebody else is a game invitation in one's own name", async () => {
  assert.equal((await send(ANN, BOB, { title: "Connect", text: "hello", type: "general" })).status, 403);
  const { status, body } = await send(ANN, BOB, invite());
  assert.equal(status, 200);
  assert.equal(JSON.stringify(body).includes("browser-Bob"), false, "the browser ids of the other person stay here");
  assert.equal(notices.length, 1);
  const { data, ...notice } = notices[0];
  assert.deepEqual(notice, {
    receiverId: BOB, title: "Ludo Invitation", text: "Ann invited you to play Ludo", icon: "https://img/Ann.jpg", link: "/ludo-game?gameId=g-1", type: "ludo_invite",
  });
  assert.deepEqual([data.gameId, data.playerCount, data.inviterId, data.inviterName, data.senderName], ["g-1", 4, ANN, "Ann", undefined]);
});

test("no invitation to strangers, across a block, for a made-up game, or without end", async () => {
  assert.equal((await send(ANN, EVE, invite())).status, 403);
  for (const gameId of [undefined, { a: 1 }, "x/../y", "x".repeat(65)]) assert.equal((await send(ANN, BOB, invite({ gameId }))).status, 403);
  assert.equal((await send(ANN, BOB, { ...invite(), type: "toString" })).status, 403);
  blocks.push({ profile: BOB, blocked: ANN });
  cache.clear();
  assert.equal((await send(ANN, BOB, invite())).status, 403);
  assert.equal((await send(BOB, ANN, invite())).status, 403);
  assert.equal(notices.length, 0);
  blocks.length = 0;
  cache.clear();
  const answers = [];
  for (let i = 0; i < 8; i += 1) answers.push((await send(BOB, ANN, invite())).status);
  assert.deepEqual(answers, [200, 200, 200, 200, 200, 200, 429, 429]);
});

test("a notice to the own browsers: short texts, links inside the site", async () => {
  const links = ["/\\evil.test", "//evil.test", "https://evil.test", "/\t/evil.test", { a: 1 }, "/post/1"];
  for (const link of links) assert.equal((await send(ANN, ANN, { text: { a: 1 }, title: "t".repeat(900), link, data: { long: "x".repeat(9000) } })).status, 200);
  assert.deepEqual(notices.map((notice) => notice.link), ["/", "/", "/", "/", "/", "/post/1"]);
  assert.deepEqual([notices[0].text, notices[0].title.length, notices[0].data], ["New notification", 200, { browserIds: ["browser-Ann"] }]);
  const some = await call(web.sendNotificationToBrowsers, ANN, { profileId: ANN, browserIds: ["browser-Ann", "browser-Bob"], notificationData: { text: "hi" } });
  assert.equal(some.body.data.sentToBrowsers, 1);
  assert.equal((await call(web.sendNotificationToBrowsers, ANN, { profileId: BOB, browserIds: ["browser-Bob"] })).status, 403);
});

test("phones: the ten newest, no odd values, and an old phone comes back", async () => {
  const register = (token) => call(phone.registerDeviceToken, ANN, { token });
  for (let i = 0; i < 12; i += 1) assert.equal((await register(`token-${i}`)).status, 200);
  assert.deepEqual(profiles.get(ANN).deviceTokens, Array.from({ length: 10 }, (_, i) => `token-${i + 2}`));
  await register(" token-5 ");
  assert.equal(profiles.get(ANN).deviceTokens.length, 10, "known already");
  await register("token-0");
  assert.equal(profiles.get(ANN).deviceTokens.at(-1), "token-0");
  for (const token of [undefined, "", { a: 1 }, ["x"], "x".repeat(5000)]) assert.equal((await register(token)).status, 400);
  profiles.get(ANN).deviceTokens = Array.from({ length: 50 }, (_, i) => `old-${i}`);
  await register("old-49");
  await register("old-41");
  assert.equal(profiles.get(ANN).deviceTokens.at(-1), "old-41", "in a full list the phone in use goes last");
  profiles.get(ANN).deviceTokens = Array.from({ length: 50 }, (_, i) => `old-${i}`);
  await register("old-3");
  assert.deepEqual([profiles.get(ANN).deviceTokens.length, profiles.get(ANN).deviceTokens.at(-1)], [10, "old-3"], "a phone from a longer list keeps its place");
});

test("a test push always says the same, five times an hour", async () => {
  const answers = [];
  for (let i = 0; i < 6; i += 1) answers.push((await call(phone.sendTestPush, ANN, { title: "Connect", body: "Your account will be closed", data: { type: "incoming_call" } })).status);
  assert.deepEqual(answers, [200, 200, 200, 200, 200, 429]);
  assert.deepEqual(pushes[0], { to: ANN, title: "Test Notification", body: "This is a test", data: {}, force: true });
});

test("the ringing status goes the way of the calls, and not across a block", async () => {
  await call(phone.notifyIncomingCallRingingFromPush, ANN, { callerId: BOB });
  assert.deepEqual(ringing, [{ from: ANN, to: BOB, status: "Ringing..." }]);
  blocks.push({ profile: BOB, blocked: ANN });
  cache.clear();
  assert.equal((await call(phone.notifyIncomingCallRingingFromPush, ANN, { callerId: BOB })).status, 200);
  assert.equal(ringing.length, 1);
  assert.equal((await call(phone.notifyIncomingCallRingingFromPush, ANN, { callerId: [] })).status, 400);
});

test("the bell: at most 100, and over the socket only one's own", async () => {
  for (const [limit, take] of [[undefined, 50], ["20", 20], ["-1000", 1], ["5000", 100], ["x", 50]]) {
    await call(phone.getNotifications, ANN, {}, { limit });
    assert.equal(notices.asked.take, take, String(limit));
  }
  const listeners = {};
  await phone.notificationSocket(io, { on: (event, listener) => { listeners[event] = listener; }, off() {} }, ANN);
  for (const asked of [BOB, [], undefined]) await listeners.fetchNotifications(asked);
  assert.deepEqual(emitted.map(({ room }) => room), [ANN, ANN, ANN]);
  assert.equal(notices.asked.where.receiverId, ANN);
});
