const test = require("node:test");
const assert = require("node:assert/strict");
const { createCarromHost } = require("./host");
const { miss } = require("./fixtures/tables");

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
    reads: 0,
    ready: () => true,
    async saveGame(record) {
      this.writes += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      rows.set(record.gameId, JSON.parse(JSON.stringify(record)));
      return true;
    },
    async loadGame(gameId) {
      this.reads += 1;
      return rows.has(gameId) ? JSON.parse(JSON.stringify(rows.get(gameId))) : null;
    },
    deleteGame: async (gameId) => rows.delete(gameId),
    listGamesForPlayer: async (pid) => [...rows.values()].filter((row) => !row.ended && row.playerProfileIds.includes(pid)),
    loadProfiles: async (ids) => new Map(ids.map((id) => [id, { fullName: `User ${id[0]}`, profilePic: `https://img/${id[0]}.png` }])),
    notifyInvite: async (_io, invite) => notified.push(invite),
    clearInviteNotifications: async (...args) => cleared.push(args),
  };
};

const makeHost = (store) => {
  const sent = [];
  const sender = (room, volatile) => ({ emit: (event, payload) => sent.push({ room, event, payload, volatile }) });
  const io = { to: (room) => ({ ...sender(room, false), volatile: sender(room, true) }) };
  return { host: createCarromHost({ io, store, saveDebounceMs: 5, timings: { sweepMs: 10000 } }), sent };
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
  let pieces = null;
  const shots = [[ANN, { x: 500, dx: 300, dy: -9990, power: 900 }], [BOB, miss(1)], [ANN, miss(0)]];
  for (const [who, shot] of shots) {
    const result = await host.handle("shoot", who, { gameId, ...shot });
    assert.equal(result.ok, true, result.error);
    pieces = result.state.pieces;
    await host.stop(); // writes what is pending
    ({ host } = makeHost(store)); // a new process with an empty memory
  }
  assert.deepEqual((await host.savedSummaries(BOB)).map((g) => [g.gameId, g.shots, g.mySeat]), [[gameId, 3, 1]]);
  const back = await host.handle("join", BOB, { gameId });
  assert.deepEqual(back.state.pieces, pieces);
  assert.equal(back.state.turnSeat, 1);
  assert.equal(back.seat, 1);
  assert.deepEqual(await host.savedSummaries(BOB), []); // it is live again
  await host.stop();
});

test("many quick changes end as the latest state, with few writes", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { color: "w", opponent: { kind: "local" } });
  for (let k = 0; k < 6; k += 1) await host.handle("shoot", ANN, { gameId, shots: k, ...miss(k % 2) });
  await host.stop();
  assert.equal(store.rows.get(gameId).data.table.shots, 6);
  assert.ok(store.writes <= 3, `writes: ${store.writes}`);
});

test("aims go out as something that may get lost, and never touch the database", async () => {
  const store = makeStore();
  const { host, sent } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { color: "w", opponent: { kind: "invite", profileId: BOB } });
  await host.handle("accept", BOB, { gameId });
  await new Promise((resolve) => setTimeout(resolve, 30)); // everything is written
  const [writes, reads] = [store.writes, store.reads];
  assert.deepEqual(await host.handle("aim", ANN, { gameId, x: 420 }), { ok: true, gameId });
  assert.equal((await host.handle("aim", ANN, { gameId: "unknown", x: 420 })).error, "not_found");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual([store.writes, store.reads], [writes, reads]);
  const aims = sent.filter((one) => one.event === "carrom:aim");
  assert.deepEqual(aims.map((one) => [one.room, one.volatile]), [[`carrom_${gameId}`, true]]);
  assert.ok(sent.filter((one) => one.event !== "carrom:aim").every((one) => !one.volatile));
  await host.stop();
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
