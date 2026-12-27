// node --test utils/unseenMessageReminderWorker.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const stub = (relative, exports) => {
  const file = require.resolve(path.join(__dirname, relative));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const mails = [];
let writes = [];
let blocked = false;
const row = { id: "m1", message: "hello", senderId: "ann", receiverId: "bob" };
stub("./db", {
  populated: (value) => ({ ...value, user: value.userDoc }),
  prisma: {
    message: {
      groupBy: async () => [{ senderId: "ann", receiverId: "bob" }],
      updateMany: async ({ data }) => { writes.push(data); return { count: 1 }; },
      findMany: async () => [row],
    },
    profile: {
      findUnique: async ({ where }) => ({ id: where.id, fullName: where.id, userDoc: { email: `${where.id}@example.test` } }),
    },
  },
});
stub("./sendEmailNotification", async (to) => { mails.push(to); });
stub("./notificationPrefs", { getUserPrefs: async () => ({ newMessageReceivedEmail: true }) });
stub("./blocks", { isBlockedBetween: async () => blocked });
const { runUnseenMessageReminderScan } = require("./unseenMessageReminderWorker");

test("an unread message is mailed about once", async () => {
  await runUnseenMessageReminderScan();
  assert.deepEqual(mails, ["bob@example.test"]);
});

test("no mail about a message of someone who is blocked, also not after the block ends", async () => {
  mails.length = 0;
  writes = [];
  blocked = true;
  await runUnseenMessageReminderScan();
  assert.deepEqual(mails, []);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].unseenReminderEmailSentAt instanceof Date);
});
