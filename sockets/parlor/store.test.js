// The SQL of the saved games and the bell, against a stand-in for Prisma.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const queries = [];
const bell = [];
let rows = [];
const record = (kind) => async (sql, ...values) => {
  queries.push({ kind, sql, values });
  return kind === "read" ? rows : 1;
};
const prisma = {
  $executeRawUnsafe: record("write"),
  $queryRawUnsafe: record("read"),
  notification: { deleteMany: async ({ where }) => (bell.push(["delete", where]), { count: 1 }) },
};
stub("../../utils/db", { prisma, isValidId: (id) => /^[0-9a-f]{24}$/.test(id), jsonArray: (v) => v });
stub("../../controllers/notificationController", { saveNotification: async (_io, one) => bell.push(["save", one]) });
Object.assign(require("../ludo/store"), { ready: () => true, isProfileId: (id) => /^[0-9a-f]{24}$/.test(id) });
const { createParlorStore, NAMES } = require("./store");

const [ANN, BOB, CAT] = ["a", "b", "c"].map((letter) => letter.repeat(24));
const placeholders = ({ sql }) => (sql.match(/\?/g) || []).length;

test("each game has its own table, made once, with a place for four", async () => {
  for (const key of ["police", "callbreak", "pool"]) {
    queries.length = 0;
    const store = createParlorStore(key);
    await store.saveGame({ gameId: "g1", host: ANN, playerProfileIds: [ANN, BOB, CAT], ended: false, createdAt: 1, updatedAt: 2, data: { v: 1 } });
    await store.listGamesForPlayer(BOB);
    await store.loadGame("g1");
    await store.deleteGame("g1");
    await store.deletesForProfile(ANN);
    assert.match(queries[0].sql, new RegExp(`^CREATE TABLE IF NOT EXISTS \`${key}games\``));
    assert.equal(queries.filter((q) => q.sql.startsWith("CREATE")).length, 1);
    queries.slice(1).forEach((q) => {
      assert.ok(q.sql.includes(`\`${key}games\``), q.sql);
      assert.equal(placeholders(q), q.values.length, q.sql);
    });
    assert.deepEqual(queries[1].values.slice(0, 5), ["g1", ANN, BOB, CAT, null]);
    assert.deepEqual(queries[2].values.slice(0, 4), [BOB, BOB, BOB, BOB]);
    assert.deepEqual(queries.at(-1).values, [ANN, ANN, ANN, ANN]);
  }
});

test("a row that can't be read is no game", async () => {
  const store = createParlorStore("police");
  rows = [{ gameId: "g1", hostId: ANN, data: "{broken", createdAt: 1n, updatedAt: 2n }];
  assert.equal(await store.loadGame("g1"), null);
  assert.deepEqual(await store.listGamesForPlayer(ANN), []);
  rows = [{ gameId: "g1", hostId: ANN, data: '{"v":1}', createdAt: 1n, updatedAt: 2n }];
  assert.deepEqual(await store.loadGame("g1"), { gameId: "g1", host: ANN, data: { v: 1 }, createdAt: 1, updatedAt: 2 });
  rows = [];
});

test("an invitation gets one bell entry with a push, its link and title", async () => {
  const expected = {
    police: ["Chor Police", "/chor-police-game/g1"],
    callbreak: ["Call Break", "/call-break-game/g1"],
    pool: ["8 Ball Pool", "/pool-game/g1"],
  };
  assert.deepEqual(Object.keys(NAMES), Object.keys(expected));
  for (const [key, [title, link]] of Object.entries(expected)) {
    bell.length = 0;
    const store = createParlorStore(key);
    await store.notifyInvite(null, { to: BOB, by: ANN, gameId: "g1", name: "Ann", avatar: null, reinvite: false });
    assert.equal(bell[0][0], "delete");
    assert.equal(bell[0][1].type, `${key}_invite`);
    const saved = bell[1][1];
    assert.deepEqual(
      [saved.receiverId, saved.title, saved.text, saved.link, saved.type, saved.pushTag, saved.data.gameId, saved.data.inviterId],
      [BOB, `${title} Invitation`, `Ann invited you to play ${title}`, link, `${key}_invite`, `${key}-invite-g1`, "g1", ANN],
    );
    await store.clearInviteNotifications(BOB, "g1");
    assert.equal(bell.length, 3);
  }
});
