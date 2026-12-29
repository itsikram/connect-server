// The rules the three board games share (./guard.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { gameIdOf, createGameRules, lightGames, openInvites, createWatchedRooms, MAX_WATCHED } = require("./guard");
const { createLudoHost } = require("./host");
const { createChessHost } = require("../chess/host");
const { createCluster } = require("./cluster");

const MINUTE = 60 * 1000;
const ids = (count, digit) => Array.from({ length: count }, (_, n) => `${digit}${String(n).padStart(23, "0")}`);
const clock = () => {
  const time = { t: 1e12 };
  return { time, now: () => time.t };
};

test("a game id is letters, digits, - and _, at most 64 of them", () => {
  for (const id of ["mfabc12345678", "lanm-abc_1", 12345, "x".repeat(64)]) assert.equal(gameIdOf(id), String(id));
  for (const id of ["", "x".repeat(65), "a b", "a/b", "a\n", "ä", { toString: 1 }, ["abc"], null, undefined, true, 1e30]) assert.equal(gameIdOf(id), "");
});

test("an invitation rings again after 30 seconds, and one person sends 30 a minute", () => {
  const { time, now } = clock();
  const rules = createGameRules({ now });
  const [me, ...friends] = ids(41, "1");
  assert.equal(rules.mayRing(me, friends[0], "g1"), true);
  assert.equal(rules.mayRing(me, friends[0], "g1"), true);
  assert.equal(rules.mayRing(me, friends[0], "g1"), false);
  time.t += 31 * 1000;
  assert.equal(rules.mayRing(me, friends[0], "g1"), true);
  const rang = friends.filter((friend) => rules.mayRing(me, friend, "g2")).length;
  assert.equal(rang, 27); // three went out above
  assert.equal(rules.mayRing(ids(1, "2")[0], friends[39], "g3"), true); // others are not held back
});

test("starting games: 30 in ten minutes, 300 a day; one that was not made does not count", async () => {
  const { time, now } = clock();
  const rules = createGameRules({ now });
  const [me] = ids(1, "3");
  const start = (ok = true) => rules.startGame(me, async () => ({ ok }));
  for (let n = 0; n < 50; n += 1) assert.equal((await start(false)).ok, false);
  const together = await Promise.all(Array.from({ length: 40 }, () => start()));
  assert.equal(together.filter(({ ok }) => ok).length, 30);
  assert.equal(together.at(-1).error, "too_many_games");
  let made = 30;
  for (let n = 0; n < 20; n += 1) {
    time.t += 11 * MINUTE;
    for (let k = 0; k < 30; k += 1) if ((await start()).ok) made += 1;
  }
  assert.equal(made, 300);
});

test("lists carry no photo data, and no invitation across a block", async () => {
  const [game] = lightGames([{ gameId: "g", players: [{ avatar: "data:image/png;base64,AAAA" }, { avatar: "https://img/a.png" }, {}] }]);
  assert.deepEqual(game.players.map((p) => p.avatar), [null, "https://img/a.png", undefined]);
  const invites = [{ by: "a", avatar: "DATA:x", cover: null }, { by: "b", avatar: "https://img/b.png" }];
  assert.deepEqual(await openInvites({ blockedAround: async () => ["b"] }, "me", invites), [{ by: "a", avatar: null, cover: null }]);
  assert.deepEqual(await openInvites({ blockedAround: async () => { throw new Error("away"); } }, "me", invites), []);
});

test("the oldest watched game makes place for a new one", () => {
  const rooms = new Set();
  const socket = { join: (room) => rooms.add(room), leave: (room) => rooms.delete(room) };
  const { joined, enterRoom } = createWatchedRooms(socket, (id) => `r_${id}`);
  for (let n = 0; n < MAX_WATCHED; n += 1) enterRoom(`g${n}`);
  enterRoom("g0"); // opened again: the newest now
  enterRoom("new");
  assert.equal(rooms.size, MAX_WATCHED);
  assert.deepEqual([joined.has("g0"), joined.has("g1"), joined.has("new")], [true, false, true]);
});

// MySQL compares without regard to letter case, so it finds the row for "ABC" too.
const makeStore = (blocked = () => false) => {
  const rows = new Map();
  return {
    rows,
    notified: [],
    ready: () => true,
    saveGame: async (record) => rows.set(record.gameId, JSON.parse(JSON.stringify(record))),
    loadGame: async (gameId) => rows.get(gameId.toLowerCase()) || null,
    deleteGame: async (gameId) => rows.delete(gameId),
    loadProfiles: async () => new Map(),
    isBlockedBetween: async (a, b) => blocked(a, b),
    async notifyInvite(_io, invite) { this.notified.push(invite); },
    clearInviteNotifications: async () => {},
  };
};

test("Ludo and chess: a saved game opens under its own id only", async () => {
  const [me] = ids(1, "4");
  const store = makeStore();
  const io = { to: () => ({ emit: () => {} }) };
  for (const create of [createLudoHost, createChessHost]) {
    const before = create({ io, store, saveDebounceMs: 1, timings: { saveDebounceMs: 1 } });
    const { gameId } = await before.handle("create", me, { playerCount: 2, seats: [{ kind: "bot" }], opponent: { kind: "bot" } });
    await new Promise((done) => setTimeout(done, 40));
    await (before.stop || before.shutdown)();
    const host = create({ io, store });
    assert.equal((await host.handle("join", me, { gameId: gameId.toUpperCase() })).error, "not_found");
    assert.equal(host.games.has(gameId.toUpperCase()), false);
    assert.equal((await host.handle("join", me, { gameId })).seat, 0);
    await (host.stop || host.shutdown)();
  }
});

test("a quiet invitation only shows in the list: no popup and no bell", async () => {
  const [me, friend] = ids(2, "5");
  const { time, now } = clock();
  const store = makeStore();
  const heard = [];
  const io = { to: (room) => ({ emit: (event) => { if (room === `user_${friend}`) heard.push(event); } }) };
  const lists = [];
  const host = createChessHost({ io, store, now, hooks: { onInvitesChanged: (id) => lists.push(id) } });
  const { gameId } = await host.handle("create", me, { opponent: { kind: "invite", profileId: friend } });
  assert.deepEqual([heard.length, lists.length, store.notified.length], [1, 1, 1]);
  for (let n = 0; n < 5; n += 1) assert.equal((await host.handle("reinvite", me, { gameId })).sent, 1);
  assert.deepEqual([heard.length, lists.length, store.notified.length], [2, 6, 2]);
  await host.handle("decline", friend, { gameId }); // the list changes again
  assert.equal(lists.length, 7);
  time.t += 31 * 1000;
  assert.equal((await host.handle("invite", me, { gameId, to: friend })).ok, true);
  assert.deepEqual([heard.length, lists.length, store.notified.length], [3, 8, 3]);
  await host.stop();
});

test("after a block a running game goes on, another round does not", async () => {
  const [me, friend] = ids(2, "6");
  let blocked = false;
  const host = createChessHost({ io: { to: () => ({ emit: () => {} }) }, store: makeStore(() => blocked) });
  const { gameId } = await host.handle("create", me, { color: "w", opponent: { kind: "invite", profileId: friend } });
  assert.equal((await host.handle("accept", friend, { gameId })).ok, true);
  blocked = true;
  assert.equal((await host.handle("move", me, { gameId, from: "e2", to: "e4" })).ok, true);
  assert.equal((await host.handle("accept", friend, { gameId })).seat, 1); // comes back through the old invitation
  await host.handle("draw", me, { gameId });
  assert.equal((await host.handle("answer", friend, { gameId, what: "draw", yes: true })).state.status, "ended");
  assert.equal((await host.handle("rematch", me, { gameId })).error, "not_allowed");
  assert.equal((await host.handle("answer", friend, { gameId, what: ["rematch"], yes: true })).error, "not_allowed");
  assert.equal((await host.handle("reinvite", me, { gameId })).error, "not_allowed");
  assert.equal((await host.handle("leave", friend, { gameId })).ok, true);
  await host.stop();
});

test("Ludo: two taps on Join take one seat", async () => {
  const [me, friend] = ids(2, "7");
  const host = createLudoHost({ io: { to: () => ({ emit: () => {} }) }, store: makeStore() });
  const { gameId } = await host.handle("create", me, { playerCount: 3, seats: [{ kind: "open" }, { kind: "open" }] });
  const [one, two] = await Promise.all([1, 2].map((slotIndex) => host.handle("accept", friend, { gameId, slotIndex })));
  assert.deepEqual([one.seat, two.seat], [1, 1]);
  assert.equal(two.state.players.filter((p) => p.profileId === friend).length, 1);
  host.shutdown();
});

test("the route between API servers opens with the secret only, and never while none is set", async () => {
  const before = { ...process.env };
  const app = { post: (_path, handler) => { app.handler = handler; } };
  const asked = async (secret) => {
    let status = 200;
    const res = { status: (code) => { status = code; return res; }, json: () => res };
    await app.handler({ get: () => secret, body: { action: "state", profileId: "p", payload: {} } }, res);
    return status;
  };
  try {
    process.env.PEER_SERVERS = "http://127.0.0.1:9";
    createCluster({ handle: async () => ({ ok: true }) }).attachRoute(app);
    process.env.LB_INTERNAL_SECRET = "the secret";
    assert.deepEqual([await asked("the secret"), await asked("the secreT"), await asked(""), await asked(undefined)], [200, 403, 403, 403]);
    delete process.env.LB_INTERNAL_SECRET;
    delete process.env.JWT_SECRET_KEY;
    assert.deepEqual([await asked(""), await asked(undefined), await asked("undefined")], [403, 403, 403]);
  } finally {
    for (const name of ["PEER_SERVERS", "LB_INTERNAL_SECRET", "JWT_SECRET_KEY"]) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});
