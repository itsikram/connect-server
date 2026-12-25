const test = require("node:test");
const assert = require("node:assert/strict");
const { createChessHost } = require("./host");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);

const makeStore = () => {
  const rows = new Map();
  const notified = [];
  const cleared = [];
  return {
    rows,
    notified,
    cleared,
    writes: 0,
    ready: () => true,
    async saveGame(record) {
      this.writes += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      rows.set(record.gameId, JSON.parse(JSON.stringify(record)));
      return true;
    },
    loadGame: async (gameId) => (rows.has(gameId) ? JSON.parse(JSON.stringify(rows.get(gameId))) : null),
    deleteGame: async (gameId) => rows.delete(gameId),
    listGamesForPlayer: async (pid) => [...rows.values()].filter((row) => !row.ended && row.playerProfileIds.includes(pid)),
    loadProfiles: async (ids) => new Map(ids.map((id) => [id, { fullName: `User ${id[0]}`, profilePic: `https://img/${id[0]}.png` }])),
    notifyInvite: async (_io, invite) => notified.push(invite),
    clearInviteNotifications: async (...args) => cleared.push(args),
  };
};

const makeHost = (store) => {
  const sent = [];
  const io = { to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }) };
  return { host: createChessHost({ io, store, saveDebounceMs: 5, timings: { sweepMs: 10000 } }), sent };
};

test("names and photos come from the database, not from the client", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const created = await host.handle("create", ANN, {
    host: { name: "Somebody Else" },
    opponent: { kind: "invite", profileId: BOB, name: "Fake" },
  });
  assert.deepEqual(created.state.players.map((p) => p.name), ["User a", "User b"]);
  assert.equal(store.notified[0].to, BOB);
  assert.equal(store.notified[0].name, "User a");
  await host.handle("accept", BOB, { gameId: created.gameId, connect: { name: "Fake" } });
  assert.deepEqual(store.cleared, [[BOB, created.gameId]]);
  await host.stop();
});

test("a game survives a server restart, on every step", async () => {
  const store = makeStore();
  let { host } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { color: "w", opponent: { kind: "invite", profileId: BOB } });
  await host.handle("accept", BOB, { gameId });
  for (const [who, from, to] of [[ANN, "e2", "e4"], [BOB, "e7", "e5"], [ANN, "g1", "f3"]]) {
    assert.equal((await host.handle("move", who, { gameId, from, to })).ok, true);
    await host.stop(); // writes what is pending
    ({ host } = makeHost(store)); // a new process with an empty memory
  }
  assert.deepEqual((await host.savedSummaries(BOB)).map((g) => [g.gameId, g.ply, g.mySeat]), [[gameId, 3, 1]]);
  const back = await host.handle("join", BOB, { gameId });
  assert.deepEqual(back.state.moves, ["e4", "e5", "Nf3"]);
  assert.equal(back.seat, 1);
  assert.deepEqual(await host.savedSummaries(BOB), []); // it is live again
  await host.stop();
});

test("many quick changes end as the latest state, with few writes", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { color: "w", opponent: { kind: "local" } });
  const squares = [["e2", "e4"], ["e7", "e5"], ["g1", "f3"], ["b8", "c6"], ["f1", "c4"], ["g8", "f6"]];
  for (const [from, to] of squares) await host.handle("move", ANN, { gameId, from, to });
  await host.stop();
  assert.equal(store.rows.get(gameId).data.moves.length, 6);
  assert.ok(store.writes <= 3, `writes: ${store.writes}`);
});

test("a deleted game is gone from the database, even with a write under way", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { opponent: { kind: "bot" } });
  await new Promise((resolve) => setTimeout(resolve, 7)); // the write has started
  await host.handle("leave", ANN, { gameId });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(store.rows.size, 0);
  assert.equal((await host.handle("join", ANN, { gameId })).error, "not_found");
  await host.stop();
});

test("without a database games simply live in memory", async () => {
  const { host } = makeHost(null);
  const { gameId, state } = await host.handle("create", ANN, { host: { name: "Ann" }, opponent: { kind: "bot" } });
  assert.equal(state.players[0].name, "Ann");
  assert.equal((await host.handle("state", ANN, { gameId })).ok, true);
  assert.deepEqual(await host.savedSummaries(ANN), []);
  await host.stop();
});
