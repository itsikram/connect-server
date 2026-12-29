// Room IDs and passwords. Run: npm run test:rooms
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRegistry, codeOf, passwordOf, matches } = require("./registry");
const { makeDatabase } = require("./fixtures/memoryDatabase");

const ANN = "a".repeat(24);

test("an ID is read however it is typed", () => {
  for (const typed of ["12345678", "1234 5678", " 1234-5678 ", 12345678, "১২৩৪ ৫৬৭৮"]) assert.equal(codeOf(typed), "12345678", String(typed));
  for (const typed of ["", null, undefined, "1234567", "123456789", "1234abcd", {}, [], NaN, true, "1".repeat(5000)]) {
    assert.equal(codeOf(typed), "", String(typed).slice(0, 20));
  }
});

test("a password may be left out, but not be too short or too long", () => {
  for (const none of ["", null, undefined, "   "]) assert.equal(passwordOf(none), "");
  assert.equal(passwordOf(" ab12 "), "ab12");
  assert.equal(passwordOf("পাসওয়ার্ড"), "পাসওয়ার্ড".normalize("NFKC"));
  for (const bad of ["abc", "x".repeat(33), 1234, {}, []]) assert.equal(passwordOf(bad), null);
});

for (const [where, database] of [["in memory", { ready: () => false }], ["with a database", makeDatabase()]]) {
  test(`a game keeps its ID and password, ${where}`, async () => {
    const rooms = createRegistry({ database });
    // Two players ask at the same moment.
    const [one, two] = await Promise.all([rooms.open("ludo", "game1", ANN), rooms.open("ludo", "game1", ANN)]);
    assert.equal(one.code, two.code);
    assert.match(one.code, /^[1-9]\d{7}$/);
    assert.equal((await rooms.byCode(one.code)).gameId, "game1");
    assert.equal(await rooms.byCode("00000000"), null);
    assert.equal(await rooms.byGame("chess", "game1"), null, "another game with the same id");

    const locked = await rooms.setPassword(one, "ab12");
    assert.ok(!locked.secret.includes("ab12"));
    const kept = await rooms.byCode(one.code);
    assert.equal(await matches(kept.secret, "ab12"), true);
    assert.equal(await matches(kept.secret, "ab13"), false);
    assert.equal(await matches(kept.secret, ""), false);
    assert.equal((await rooms.setPassword(locked, "")).secret, null);

    await rooms.drop(one);
    assert.equal(await rooms.byCode(one.code), null);
    assert.equal(await rooms.byGame("ludo", "game1"), null);
  });
}

test("no two rooms share an ID", async () => {
  const codes = ["11111111", "11111111", "11111111", "22222222"];
  for (const database of [{ ready: () => false }, makeDatabase()]) {
    let next = 0;
    const rooms = createRegistry({ database, makeCode: () => codes[next++] });
    assert.equal((await rooms.open("ludo", "a", ANN)).code, "11111111");
    assert.equal((await rooms.open("pool", "b", ANN)).code, "22222222");
  }
});

test("another server finds the room, and it still has its password after a restart", async () => {
  const database = makeDatabase();
  const first = createRegistry({ database });
  const room = await first.setPassword(await first.open("carrom", "g", ANN), "open sesame");
  const second = createRegistry({ database });
  assert.equal((await second.byCode(room.code)).secret, room.secret);
  assert.equal((await second.byGame("carrom", "g")).code, room.code);
  assert.equal((await second.open("carrom", "g", ANN)).code, room.code);
});

test("asked while the database is still away: that answer is not kept", async () => {
  const row = { code: "12345678", game: "ludo", gameId: "early", hostId: "a".repeat(24), secret: "salt:hash" };
  let ready = false;
  const rooms = createRegistry({ database: { ready: () => ready, byGame: async () => ({ ...row }) } });
  assert.equal(await rooms.byGame("ludo", "early"), null);
  ready = true;
  assert.equal((await rooms.byGame("ludo", "early")).secret, "salt:hash", "a room with a password would stand open");
});
