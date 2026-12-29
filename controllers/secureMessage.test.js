// node --test controllers/secureMessage.test.js
// What each person hears when the receiver opens, keeps or unlocks a secure message.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const stub = (relative, exports) => {
  const file = require.resolve(path.join(__dirname, relative));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const alice = "a".repeat(24);
const bob = "b".repeat(24);
const message = { id: "1".repeat(24), room: `${alice}_${bob}`, senderId: alice, receiverId: bob };
let blocked = false;
const asked = [];
const answer = (name, result) => async (ids) => {
  asked.push([name, ids]);
  return ids.profileId === bob ? { ok: true, message, ...result } : { ok: false, status: 403, error: "no" };
};
const secure = { state: "sealed", expiresAt: "tomorrow", openedAt: null, kept: true };
stub("../utils/db", { prisma: {}, isValidId: () => true, populated: (row) => row });
stub("../utils/personalDriveMessage", async () => true);
stub("../utils/cloudinaryCleanup", {});
stub("../utils/chatNotifications", {});
stub("../utils/messageStatus", {});
stub("../utils/conversationPage", {});
stub("../utils/requestContacts", {});
stub("../utils/messagedContacts", {});
stub("../utils/hiddenChats", {});
stub("../utils/chatRules", { personId: (id) => id, mayReach: async () => !blocked });
stub("../utils/secureMessages", {
  openSecureMessage: answer("open", { openedAt: "now", content: { text: "hi" } }),
  finishSecureMessage: answer("finish", {}),
  keepSecureMessage: answer("keep", { secure }),
  unlockSecureMessage: answer("unlock", { message: { ...message, message: "hi", attachment: null, messageType: "text" } }),
});
const controller = require("./messageController");

const call = async (handler, profileId = bob) => {
  const sent = [];
  const io = { to: (rooms) => ({ emit: (event, data) => sent.push({ rooms, event, data }) }) };
  const res = { code: 0, set: () => {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  const req = { body: { messageId: message.id }, profile: { _id: profileId, id: profileId }, app: { get: () => io } };
  await handler(req, res, (error) => { throw error; });
  return { sent, code: res.code, body: res.body };
};

test("opening tells both people, without the content", async () => {
  const { sent, body } = await call(controller.openSecureMessage);
  assert.equal(body.content.text, "hi");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, "secureMessageOpened");
  assert.deepEqual(sent[0].rooms, [message.room, alice, bob]);
  assert.equal(sent[0].data.openedAt, "now");
  assert.ok(!JSON.stringify(sent).includes("hi\""));
});

test("closing the popup is not announced", async () => {
  const { sent, code } = await call(controller.finishSecureMessage);
  assert.equal(code, 200);
  assert.deepEqual(sent, []);
});

test("keeping tells both people that it is sealed again", async () => {
  const { sent, body } = await call(controller.keepSecureMessage);
  assert.equal(body.expiresAt, "tomorrow");
  assert.equal(sent[0].event, "secureMessageOpened");
  assert.deepEqual([sent[0].data.state, sent[0].data.kept, sent[0].data.messageId], ["sealed", true, message.id]);
});

test("unlocking reaches both people as an edit with the new kind", async () => {
  const { sent, body } = await call(controller.unlockSecureMessage);
  for (const data of [sent[0].data, body]) {
    assert.deepEqual([data.message, data.messageType, data.isEdited], ["hi", "text", false]);
  }
  assert.equal(sent[0].event, "messageEdited");
});

test("refusals and blocks", async () => {
  const refused = await call(controller.unlockSecureMessage, alice);
  assert.equal(refused.code, 403);
  assert.deepEqual(refused.sent, []);
  blocked = true;
  const { sent } = await call(controller.keepSecureMessage);
  assert.deepEqual(sent[0].rooms, [bob]);
});
