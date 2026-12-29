// What an invitation brings to the bell, the phone and the inbox.
// Run: npm run test:rooms
const test = require("node:test");
const assert = require("node:assert/strict");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
const messages = [];
const bell = [];
const pushes = [];
const emitted = [];
let known = true;
let refused = null;
let pushFails = false;

const stub = (request, exports) => {
  const file = require.resolve(request);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub("../../utils/db", {
  isValidId: (id) => /^[0-9a-f]{24}$/.test(id),
  prisma: {
    message: {
      findFirst: async ({ where }) => messages.find((one) => one.senderId === where.senderId && one.tempId === where.tempId) || null,
      create: async ({ data }) => {
        const row = { _id: `m${messages.length + 1}`, ...data };
        messages.push(row);
        const { unseenReminderEmailSentAt, ...shown } = row;
        return shown;
      },
    },
    profile: { findUnique: async ({ where }) => ({ _id: where.id, id: where.id, fullName: "Ann Lee", profilePic: "https://img/ann.jpg", userDoc: { id: "u1" } }) },
    notification: { deleteMany: async () => ({ count: 0 }) },
  },
});
stub("../../config/prisma", { isMySQLReady: () => true });
stub("../../utils/chatRules", { knowEachOther: async () => known, sendLimitReason: () => refused, REMINDER_OMIT: {} });
stub("../../utils/messagePreview", { senderDisplayName: (profile) => profile.fullName });
stub("../../utils/messageStatus", { deliverIfReceiverOnline: async () => {} });
stub("../../controllers/notificationController", { saveNotification: async (_io, entry) => bell.push(entry) });
stub("../../utils/pushNotifications", {
  sendPushToProfile: async (to, push) => {
    if (pushFails) throw new Error("no push service");
    pushes.push({ to, ...push });
  },
});

const { siteAddress } = require("./invitation");
const { createParlorStore } = require("../parlor/store");
const STORES = {
  ludo: require("../ludo/store"),
  chess: require("../chess/store"),
  carrom: require("../carrom/store"),
  police: createParlorStore("police"),
  callbreak: createParlorStore("callbreak"),
  pool: createParlorStore("pool"),
};
const PAGES = {
  ludo: ["Ludo", "ludo-game"],
  chess: ["Chess", "chess-game"],
  carrom: ["Carrom", "carrom-game"],
  police: ["Chor Police", "chor-police-game"],
  callbreak: ["Call Break", "call-break-game"],
  pool: ["8 Ball Pool", "pool-game"],
};
const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
const invite = (game, gameId, reinvite = false) =>
  STORES[game].notifyInvite(io, {
    to: BOB,
    gameId,
    reinvite,
    inviteId: "i1",
    // Ludo says who invites in one way, the other games in another.
    ...(game === "ludo" ? { from: { profileId: ANN, name: "Ann Lee", avatar: "https://img/ann.jpg" }, slotIndex: 1, playerCount: 4 } : { by: ANN, name: "Ann Lee", avatar: "https://img/ann.jpg" }),
  });

test.beforeEach(() => {
  [messages, bell, pushes, emitted].forEach((list) => (list.length = 0));
  known = true;
  refused = null;
  pushFails = false;
});

for (const [game, [title, page]] of Object.entries(PAGES)) {
  test(`${game}: the bell, the phone and the inbox`, async () => {
    await invite(game, "abc123");
    assert.equal(bell.length, 1);
    assert.equal(bell[0].link, `/${page}/abc123`);
    assert.equal(bell[0].type, `${game}_invite`);

    assert.equal(pushes.length, 1, "one push, not a second one for the message");
    assert.equal(pushes[0].to, BOB);
    assert.equal(pushes[0].body, `Ann Lee invited you to play ${title}`);
    assert.deepEqual(pushes[0].data, { type: `${game}_invite`, game, gameId: "abc123", link: `/${page}/abc123`, senderId: ANN });

    assert.equal(messages.length, 1);
    const [message] = messages;
    assert.equal(message.senderId, ANN);
    assert.equal(message.receiverId, BOB);
    assert.equal(message.room, `${ANN}_${BOB}`);
    assert.equal(message.messageType, "game");
    assert.equal(message.message, `🎲 Let's play ${title}!\nTap to join my game: ${siteAddress()}/${page}/abc123`);
    assert.ok(message.unseenReminderEmailSentAt, "no mail about it");
    assert.deepEqual(emitted.map(({ room, event }) => [room, event]), [
      [`${ANN}_${BOB}`, "newMessage"],
      [ANN, "messageSent"],
      [BOB, "newMessageToUser"],
    ]);
    assert.ok(!JSON.stringify(emitted).includes("unseenReminder"));
  });
}

test("asking again rings again, but writes nothing twice", async () => {
  await Promise.all([invite("chess", "g1"), invite("chess", "g1", true)]);
  await invite("chess", "g1", true);
  assert.equal(messages.length, 1);
  assert.equal(pushes.length, 3);
  await invite("chess", "g2");
  assert.equal(messages.length, 2, "another game");
});

test("limits of messages to new people hold here too", async () => {
  known = false;
  refused = "Too many messages to new people.";
  await invite("pool", "g3");
  assert.equal(messages.length, 0);
  assert.equal(bell.length, 1, "the invitation itself has its own limits");
});

test("a failing push stops neither the bell nor the inbox", async () => {
  pushFails = true;
  await invite("carrom", "g4");
  assert.equal(bell.length, 1);
  assert.equal(messages.length, 1);
});

test("links lead to the website, whatever is configured", () => {
  const { CLIENT_URL, FRONTEND_URL } = process.env;
  try {
    delete process.env.FRONTEND_URL;
    process.env.CLIENT_URL = "";
    assert.equal(siteAddress(), "https://connect-bd.online");
    process.env.CLIENT_URL = "https://example.test/app/, https://other.test";
    assert.equal(siteAddress(), "https://example.test");
    process.env.CLIENT_URL = "javascript:alert(1)";
    assert.equal(siteAddress(), "https://connect-bd.online");
  } finally {
    for (const [key, value] of Object.entries({ CLIENT_URL, FRONTEND_URL })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
