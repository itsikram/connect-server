const test = require("node:test");
const assert = require("node:assert/strict");
const { createParlorHost } = require("./host");
const { standIn, aimingGame } = require("./fixtures/standIn");
const { makeStore } = require("./fixtures/memoryStore");

const [ANN, BOB, CAT, DAN] = ["a", "b", "c", "d"].map((letter) => letter.repeat(24));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const invite = (profileId) => ({ kind: "invite", profileId, name: "Fake" });
const PLAY = { move: { type: "play" } };

const hosts = [];
test.after(() => Promise.all(hosts.map((host) => host.stop())));

const makeHost = (store, game = standIn("police", 4), timings = {}) => {
  const sent = [];
  const sender = (room, volatile) => ({ emit: (event, payload) => sent.push({ room, event, payload, volatile }) });
  const io = { to: (room) => ({ ...sender(room, false), volatile: sender(room, true) }) };
  const host = createParlorHost({ game, io, store, saveDebounceMs: 5, timings: { sweepMs: 10000, ...timings } });
  hosts.push(host);
  return { host, sent };
};

/** Ann invites three, all of them sit down. */
const fullTable = async (host) => {
  const { gameId } = await host.handle("create", ANN, { seats: [invite(BOB), invite(CAT), invite(DAN)] });
  for (const who of [BOB, CAT, DAN]) assert.equal((await host.handle("accept", who, { gameId })).ok, true);
  return gameId;
};

test("three people are invited at once, with names from the database, and everybody sees only their own secret", async () => {
  const store = makeStore();
  const { host, sent } = makeHost(store);
  const made = await host.handle("create", ANN, { host: { name: "Somebody Else" }, seats: [invite(BOB), invite(CAT), invite(DAN)] });
  assert.deepEqual(made.state.players.map((p) => p.name), ["User a", "User b", "User c", "User d"]);
  assert.deepEqual(store.notified.map((one) => [one.to, one.type, one.name]), [BOB, CAT, DAN].map((to) => [to, "police_invite", "User a"]));
  for (const who of [BOB, CAT, DAN]) await host.handle("accept", who, { gameId: made.gameId, connect: { name: "Fake" } });
  assert.deepEqual(store.cleared, [BOB, CAT, DAN].map((who) => [who, made.gameId]));
  const secrets = host.games.get(made.gameId).match.secrets;
  [ANN, BOB, CAT, DAN].forEach((who, seat) => {
    const mine = sent.filter((one) => one.room === `user_${who}`);
    const text = JSON.stringify(mine);
    assert.deepEqual(secrets.filter((word) => text.includes(word)), [secrets[seat]]);
  });
});

test("a game survives a server restart, on every step, and lists carry no secrets", async () => {
  const store = makeStore();
  let { host } = makeHost(store);
  const gameId = await fullTable(host);
  const secrets = host.games.get(gameId).match.secrets;
  for (const who of [ANN, BOB, CAT, DAN, ANN]) {
    const result = await host.handle("move", who, { gameId, ...PLAY });
    assert.equal(result.ok, true, result.error);
    await host.stop(); // writes what is pending
    ({ host } = makeHost(store)); // a new process with an empty memory
  }
  const listed = await host.savedSummaries(CAT);
  assert.deepEqual(listed.map((one) => [one.gameId, one.mySeat, one.turnSeat]), [[gameId, 2, 1]]);
  assert.ok(!secrets.some((word) => JSON.stringify(listed).includes(word)));
  const back = await host.handle("join", CAT, { gameId });
  assert.deepEqual(back.state.match.secrets, [null, null, secrets[2], null]);
  assert.deepEqual(back.state.match.played, [0, 1, 2, 3, 0]);
  assert.equal((await host.handle("state", "e".repeat(24), { gameId })).error, "not_member");
  assert.deepEqual(await host.savedSummaries(CAT), []); // it is live again
  assert.equal((await host.handle("move", BOB, { gameId, ...PLAY })).ok, true);
});

test("many quick changes end as the latest state, with few writes", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { seats: [{ kind: "local" }, { kind: "local" }, { kind: "local" }] });
  for (let k = 0; k < 8; k += 1) assert.equal((await host.handle("move", ANN, { gameId, ...PLAY })).ok, true);
  await host.stop();
  assert.equal(store.rows.get(gameId).data.match.played.length, 8);
  assert.ok(store.writes <= 3, `writes: ${store.writes}`);
});

test("a deleted game is gone from the database, even with a write under way", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const { gameId } = await host.handle("create", ANN, { seats: [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }] });
  await pause(7); // the write has started
  await host.handle("leave", ANN, { gameId });
  await pause(30);
  assert.equal(store.rows.size, 0);
  assert.equal((await host.handle("join", ANN, { gameId })).error, "not_found");
});

test("without a database games simply live in memory", async () => {
  const { host } = makeHost(null);
  const { gameId, state } = await host.handle("create", ANN, { host: { name: "Ann" }, seats: [] });
  assert.equal(state.players[0].name, "Ann");
  assert.equal((await host.handle("state", ANN, { gameId })).ok, true);
  assert.deepEqual(await host.savedSummaries(ANN), []);
});

test("the clock plays the computer's turns and waits, and only runs while there is a game", async () => {
  const { host } = makeHost(makeStore(), standIn("police", 4), { tickMs: 5, botDelayMs: 5, autoMs: 5 });
  assert.equal(host.ticking(), false);
  const { gameId } = await host.handle("create", ANN, { seats: [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }] });
  assert.equal(host.ticking(), true);
  await host.handle("move", ANN, { gameId, ...PLAY });
  await pause(150);
  assert.deepEqual(host.games.get(gameId).match.played, [0, 1, 2, 3]);
  await host.handle("move", ANN, { gameId, move: { type: "play", wait: true } });
  await pause(150);
  assert.deepEqual(host.games.get(gameId).match.played, [0, 1, 2, 3, 0, 1, 2, 3]);
  await host.handle("leave", ANN, { gameId });
  await pause(30);
  assert.equal(host.ticking(), false);
});

test("the clock starts again for a game that is loaded", async () => {
  const store = makeStore();
  const first = makeHost(store);
  const { gameId } = await first.host.handle("create", ANN, { seats: [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }] });
  await first.host.handle("move", ANN, { gameId, ...PLAY });
  await first.host.stop();
  const { host } = makeHost(store, standIn("police", 4), { tickMs: 5, botDelayMs: 5 });
  await host.handle("join", ANN, { gameId });
  await pause(150);
  assert.deepEqual(host.games.get(gameId).match.played, [0, 1, 2, 3]);
});

test("nobody sits down with somebody they blocked or who blocked them; a running game goes on", async () => {
  const store = makeStore();
  const { host, sent } = makeHost(store);
  const rings = () => sent.filter((one) => one.event === "police:invite").length;

  store.blocks.add(`${CAT}:${ANN}`);
  assert.equal((await host.handle("create", ANN, { seats: [invite(BOB), invite(CAT)] })).error, "not_allowed");
  assert.equal(rings(), 0);
  store.blocks.clear();

  // Two of the invited blocked each other: the second one can't sit down.
  const { gameId } = await host.handle("create", ANN, { seats: [invite(BOB), invite(CAT), invite(DAN)] });
  store.blocks.add(`${BOB}:${CAT}`);
  assert.equal((await host.handle("accept", BOB, { gameId })).error, "not_allowed"); // Cat is invited
  assert.equal((await host.handle("accept", CAT, { gameId })).error, "not_allowed");
  store.blocks.clear();
  for (const who of [BOB, CAT, DAN]) assert.equal((await host.handle("accept", who, { gameId })).ok, true);

  store.blocks.add(`${DAN}:${BOB}`);
  assert.equal((await host.handle("reinvite", BOB, { gameId })).error, "not_allowed");
  assert.equal((await host.handle("move", ANN, { gameId, ...PLAY })).ok, true);
  assert.equal((await host.handle("move", BOB, { gameId, move: { type: "play", win: true } })).ok, true);
  assert.equal((await host.handle("rematch", DAN, { gameId })).error, "not_allowed");
  assert.equal((await host.handle("rematch", ANN, { gameId })).ok, true);
  assert.equal((await host.handle("answer", BOB, { gameId, what: "rematch", yes: true })).error, "not_allowed");
  assert.equal((await host.handle("answer", BOB, { gameId, what: "rematch", yes: false })).ok, true);

  store.down = true;
  assert.equal((await host.handle("create", ANN, { seats: [invite(BOB)] })).error, "server_error");
});

test("invitations: bad people are refused, a repeated one rings twice at most", async () => {
  const store = makeStore();
  const { host, sent } = makeHost(store);
  const me = "1".repeat(24);
  const friend = "2".repeat(24);
  for (const profileId of [undefined, "nobody", { toString: 1 }]) {
    assert.equal((await host.handle("create", me, { seats: [{ kind: "invite", profileId }] })).error, "bad_request");
  }
  const { gameId } = await host.handle("create", me, { seats: [invite(friend)] });
  for (let n = 0; n < 6; n += 1) assert.equal((await host.handle("reinvite", me, { gameId })).ok, true);
  assert.equal(sent.filter((one) => one.event === "police:invite").length, 2);
  assert.equal(store.notified.length, 2);
  assert.equal((await host.handle("invites", friend)).invites.length, 1);
});

test("a player who leaves a table of four is replaced by the computer and drops out of the saved row", async () => {
  const store = makeStore();
  const { host } = makeHost(store);
  const gameId = await fullTable(host);
  assert.equal((await host.handle("leave", CAT, { gameId })).ok, true);
  await host.handle("away", DAN, { gameId }, {});
  const replaced = await host.handle("replaceBot", ANN, { gameId, playerIndex: 3, level: "hard" });
  assert.equal(replaced.ok, true, replaced.error);
  assert.deepEqual(replaced.state.players.map((p) => p.kind), ["human", "human", "bot", "bot"]);
  await host.stop();
  assert.deepEqual(store.rows.get(gameId).playerProfileIds, [ANN, BOB]);
});

test("aims go out as something that may get lost, and never touch the database", async () => {
  const store = makeStore();
  const { host, sent } = makeHost(store, aimingGame());
  const { gameId } = await host.handle("create", ANN, { seats: [invite(BOB)] });
  await host.handle("accept", BOB, { gameId });
  await pause(30); // everything is written
  const [writes, reads] = [store.writes, store.reads];
  assert.deepEqual(await host.handle("aim", ANN, { gameId, aim: { dx: 5, extra: "no" } }), { ok: true, gameId });
  assert.equal((await host.handle("aim", BOB, { gameId, aim: { dx: 5 } })).error, "not_your_turn");
  assert.equal((await host.handle("aim", ANN, { gameId: "unknown", aim: { dx: 5 } })).error, "not_found");
  await pause(30);
  assert.deepEqual([store.writes, store.reads], [writes, reads]);
  const aims = sent.filter((one) => one.event === "pool:aim");
  assert.deepEqual(aims.map((one) => [one.room, one.volatile, one.payload.aim]), [[`pool_${gameId}`, true, { dx: 5 }]]);
  assert.ok(sent.filter((one) => one.event !== "pool:aim").every((one) => !one.volatile));
});
