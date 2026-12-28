// Run: node --test utils/chatRules.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
const EVE = "e".repeat(24);

const tables = { block: [], profileConnect: [], message: [] };
let down = false;
const official = new Set();
// Relations (`connectDoc`) are only asked for `isOfficial` here.
const fits = (row, { OR, ...rest }) =>
  Object.entries(rest).every(([key, value]) =>
    (key.endsWith("Doc") ? official.has(row[key.slice(0, -3)]) === value.isOfficial : row[key] === value)) &&
  (!OR || OR.some((rule) => fits(row, rule)));
const rowsOf = (name, where) => {
  if (down) throw new Error("database down");
  return tables[name].filter((row) => fits(row, where));
};
const table = (name) => ({
  count: async ({ where }) => rowsOf(name, where).length,
  findMany: async ({ where }) => rowsOf(name, where),
  findFirst: async ({ where }) => rowsOf(name, where)[0] || null,
});
const path = require.resolve("./db");
require.cache[path] = {
  id: path,
  filename: path,
  loaded: true,
  exports: {
    prisma: { block: table("block"), profileConnect: table("profileConnect"), message: table("message") },
    isValidId: require("./objectId").isValidId,
  },
};
const cache = require("./cache");
const rules = require("./chatRules");

test.beforeEach(() => {
  Object.keys(tables).forEach((name) => { tables[name] = []; });
  down = false;
  cache.clear();
});

test("an id is only taken the way it is stored", () => {
  assert.equal(rules.personId(BOB), BOB);
  for (const bad of [BOB.toUpperCase(), undefined, null, 5, "", "nope", {}, [BOB], { toString: 1 }, `${BOB}\n`]) {
    assert.equal(rules.personId(bad), "", JSON.stringify(bad));
  }
});

test("a block counts in both directions and says whose it is", async () => {
  tables.block = [{ profile: ANN, blocked: BOB }];
  assert.equal(await rules.blockReason(ANN, BOB), "You blocked this user");
  assert.equal(await rules.blockReason(BOB, ANN), "You are blocked by this user");
  assert.equal(await rules.blockReason(ANN, EVE), "");
  assert.equal(await rules.mayReach(ANN, BOB), false);
  assert.equal(await rules.mayReach(BOB, ANN), false);
  assert.equal(await rules.mayReach(ANN, EVE), true);
  assert.equal(await rules.mayReach(ANN, ANN), true);
});

test("a new block counts at once although the answer is remembered", async () => {
  assert.equal(await rules.mayReach(ANN, BOB), true);
  tables.block = [{ profile: BOB, blocked: ANN }];
  cache.invalidateModels(["Block"]); // what every write to the table does
  assert.equal(await rules.mayReach(ANN, BOB), false);
});

test("without an answer from the database nobody is let through", async () => {
  down = true;
  await assert.rejects(rules.blockReason(ANN, BOB));
  await assert.rejects(rules.mayReach(ANN, BOB));
  await assert.rejects(rules.areConnected(ANN, BOB));
  await assert.rejects(rules.knowEachOther(ANN, BOB));
});

test("connected means that each of the two has the other", async () => {
  tables.profileConnect = [{ profile: ANN, connect: BOB }];
  assert.equal(await rules.areConnected(ANN, BOB), false);
  cache.clear();
  tables.profileConnect.push({ profile: BOB, connect: ANN });
  assert.equal(await rules.areConnected(BOB, ANN), true);
  assert.equal(await rules.areConnected(BOB, ANN, { peopleOnly: true }), true);
  official.add(BOB);
  cache.clear();
  assert.equal(await rules.areConnected(ANN, BOB), true);
  assert.equal(await rules.areConnected(ANN, BOB, { peopleOnly: true }), false, "everybody is connected with the official account");
  official.clear();
});

test("somebody who wrote before is not new", async () => {
  assert.equal(await rules.knowEachOther(ANN, EVE), false);
  tables.message = [{ id: "m1", senderId: EVE, receiverId: ANN }];
  assert.equal(await rules.knowEachOther(ANN, EVE), true);
  assert.equal(await rules.knowEachOther(EVE, ANN), true);
});

test("30 new people in an hour, and people one knows are not counted", () => {
  const from = "1".repeat(24);
  for (let i = 0; i < 30; i += 1) assert.equal(rules.sendLimitReason(from, `new-${i}`, false), "");
  assert.match(rules.sendLimitReason(from, "one-more", false), /many new people/);
  assert.equal(rules.sendLimitReason(from, "a-friend", true), "");
  assert.equal(rules.sendLimitReason("2".repeat(24), "one-more", false), "", "somebody else is not held up");
});

test("messages without end are held up, sharing photos with twenty people is not", () => {
  const from = "3".repeat(24);
  for (let i = 0; i < 200; i += 1) assert.equal(rules.sendLimitReason(from, `friend-${i % 20}`, true), "");
  const flood = "4".repeat(24);
  const answers = Array.from({ length: 101 }, () => rules.sendLimitReason(flood, BOB, true));
  assert.deepEqual(answers.slice(0, 100).filter(Boolean), []);
  assert.match(answers[100], /too fast/);
});

test("the AI answers 20 times a minute, and speaking is limited per pair", () => {
  for (let i = 0; i < 20; i += 1) assert.equal(rules.aiLimitReason(ANN), "");
  assert.match(rules.aiLimitReason(ANN), /wait a moment/);
  assert.equal(rules.aiLimitReason(BOB), "");
  for (let i = 0; i < 20; i += 1) assert.equal(rules.maySpeak(ANN, BOB), true);
  assert.equal(rules.maySpeak(ANN, BOB), false);
  assert.equal(rules.maySpeak(ANN, EVE), true);
});

test("a message as the clients send it", () => {
  assert.deepEqual(rules.readMessage({ message: "hi", attachment: false, messageType: "text", tempId: "t-1" }), {
    message: "hi", attachment: undefined, messageType: "text", duration: undefined, tempId: "t-1",
  });
  const voice = { message: "", attachment: "https://files.test/api/media/main/abcdefghijkl/voice.mp3", messageType: "audio", duration: 3.5, tempId: 17 };
  assert.deepEqual(rules.readMessage(voice), voice);
  assert.equal(rules.readMessage({ message: "x", messageType: null }).messageType, "text");
  assert.equal(rules.readMessage({ message: "x", attachment: "drive-chat:abc" }).attachment, "drive-chat:abc");
  assert.equal(rules.readMessage({ message: "আ".repeat(20000) }).error, undefined);
});

test("what is not a message gets a plain answer", () => {
  assert.match(rules.readMessage({ message: "আ".repeat(22000) }).error, /too long/);
  assert.equal(rules.readMessage({ message: "x", messageType: "call", tempId: "t-9" }).tempId, "t-9", "the client can still mark its bubble");
  for (const attachment of [{ a: 1 }, ["x"], 5, "javascript:alert(1)", "data:text/html,x", `https://x.test/${"a".repeat(9000)}`]) {
    assert.match(rules.readMessage({ message: "x", attachment }).error, /file cannot be sent/, String(attachment).slice(0, 30));
  }
  for (const messageType of ["call", "Call", { a: 1 }, "x".repeat(17), "a b"]) {
    assert.match(rules.readMessage({ message: "x", messageType }).error, /cannot be sent/);
  }
  const odd = rules.readMessage({ message: { a: 1 }, duration: "NaN", tempId: { a: 1 } });
  assert.deepEqual([odd.message, odd.duration, odd.tempId], [undefined, undefined, undefined]);
  assert.equal(rules.readMessage({ message: "x", duration: Infinity, tempId: "t".repeat(192) }).tempId, undefined);
});

test("reactions are one emoji or an old word", () => {
  const offered = ["👍", "❤️", "❤", "🥰", "😘", "😂", "🔥", "😍", "💋", "👋", "✨", "🗣️", "🤨", "👍🏽", "👩‍❤️‍👨", "🇧🇩", "like", "love", "haha", "angry"];
  assert.deepEqual(offered.filter((value) => !rules.isReaction(value)), []);
  const refused = ["", null, undefined, 5, {}, "x", "hello", "5", "👍👍", "👍 hi", "<b>", "❤️".repeat(20), "x".repeat(5000)];
  assert.deepEqual(refused.filter((value) => rules.isReaction(value)), []);
});

test("moods keep what the clients send and lose everything else", () => {
  const sent = {
    emotion: "🤨 Eyebrow Raise", emotionText: "Eyebrow Raise", emoji: "🤨", confidence: 0.8, quality: 0.7, expression: "eyebrow_raise",
    expressionData: { dominant: "eyebrow_raise" }, detectedExpressions: ["eyebrow_raise"], emotionScores: { Happy: 0.1 },
  };
  assert.deepEqual(rules.readMood(sent), sent);
  assert.deepEqual(rules.readMood({ emotion: "😄 Smiling" }), {
    emotion: "😄 Smiling", emotionText: "😄 Smiling", emoji: undefined, confidence: undefined, quality: undefined,
    expression: "none", expressionData: {}, detectedExpressions: [], emotionScores: {},
  });
  for (const emotion of [undefined, "", { a: 1 }, "z".repeat(65), 5]) assert.deepEqual(rules.readMood({ emotion }), {});
  assert.deepEqual(rules.readMood(null), {});
  const huge = rules.readMood({
    emotion: "😄 Smiling", emotionText: { a: 1 }, emoji: "z".repeat(40), confidence: "a", quality: Infinity, expression: "z".repeat(5000),
    expressionData: [], detectedExpressions: { a: 1 }, emotionScores: { long: "z".repeat(5000) },
  });
  assert.deepEqual(huge, rules.readMood({ emotion: "😄 Smiling" }));
});

test("the time a phone gives is taken only when it can be right", () => {
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const hour = 60 * 60 * 1000;
  assert.deepEqual(rules.readLate({ sentAt: ago(hour) }).received, false);
  assert.equal(rules.readLate({ sentAt: ago(hour), received: true }).received, true);
  assert.ok(rules.readLate({ sentAt: ago(13 * 24 * hour) }).timestamp instanceof Date);
  for (const sentAt of [undefined, null, "", "soon", ago(-hour), ago(15 * 24 * hour), "1970-01-01", 5, {}, ["2026-12-29"], "2".repeat(80)]) {
    assert.deepEqual(rules.readLate({ sentAt, received: true }), {}, String(sentAt));
  }
  assert.deepEqual(rules.readLate(), {});
});

test("a message with an earlier time does not make its file older than it is", () => {
  const { madeAt, newId } = require("./objectId");
  const early = new Date(Date.now() - 24 * 60 * 60 * 1000);
  assert.ok(Date.now() - new Date(madeAt({ id: newId(), timestamp: early })).getTime() < 5000);
  const usual = new Date();
  assert.equal(madeAt({ id: newId(), timestamp: usual }), usual);
  assert.equal(madeAt({ id: "c".repeat(25), timestamp: early }), early);
});
