// The three real games on the online host: a table, a move, a save and a load.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createParlorHost } = require("./host");
const { GAMES } = require("./index");
const { makeStore } = require("./fixtures/memoryStore");

const [ANN, BOB] = ["a", "b"].map((letter) => letter.repeat(24));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const timings = { tickMs: 5, botDelayMs: 1, autoMs: 1, sweepMs: 10000 };
const bots = [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }];

const hostFor = (game, store) => createParlorHost({ game, store, saveDebounceMs: 5, timings });

/** The saved game loads again as the same table. */
const reload = async (game, store, host, gameId) => {
  const before = (await host.handle("state", ANN, { gameId })).state;
  await host.stop();
  const next = hostFor(game, store);
  const [listed] = await next.savedSummaries(ANN);
  if (before.status !== "ended") assert.equal(listed.gameId, gameId);
  const after = (await next.handle("state", ANN, { gameId })).state;
  await next.stop();
  assert.deepEqual(after.match, before.match);
  return listed;
};

test("chor police: the computer plays rounds beside one person, chits stay hidden", async () => {
  const store = makeStore();
  const game = GAMES.police;
  const host = hostFor(game, store);
  const { gameId } = await host.handle("create", ANN, { seats: bots, options: { rounds: 5 } });
  for (let n = 0; n < 200; n += 1) {
    const { state } = await host.handle("state", ANN, { gameId });
    if (state.match.round > 2) break;
    if (state.match.phase === "guess") {
      assert.ok(state.match.chits.includes(null));
      if (state.turnSeat === 0) {
        const guess = [0, 1, 2, 3].find((seat) => seat !== state.match.police && seat !== state.match.babu);
        assert.equal((await host.handle("move", ANN, { gameId, seq: state.match.seq, move: { type: "guess", seat: guess } })).ok, true);
      }
    }
    await pause(10);
  }
  const listed = await reload(game, store, host, gameId);
  assert.ok(!JSON.stringify(listed).includes("chor"));
});

test("call break: bids and cards are played, other hands are never sent", async () => {
  const store = makeStore();
  const game = GAMES.callbreak;
  const host = hostFor(game, store);
  const { gameId } = await host.handle("create", ANN, { seats: bots });
  let cards = 0;
  for (let n = 0; n < 300 && cards < 3; n += 1) {
    const { state } = await host.handle("state", ANN, { gameId });
    assert.deepEqual(state.match.hands.slice(1), [null, null, null]);
    if (state.turnSeat === 0) {
      const move = state.match.phase === "bid" ? { type: "bid", bid: 2 } : { type: "card", card: state.match.legal[0] };
      const played = await host.handle("move", ANN, { gameId, seq: state.match.seq, move });
      assert.equal(played.ok, true, played.error);
      if (move.type === "card") cards += 1;
    }
    await pause(10);
  }
  assert.equal(cards, 3);
  const listed = await reload(game, store, host, gameId);
  assert.equal(listed.players.length, 4);
  assert.ok(!("match" in listed) && !("hands" in listed));
});

test("pool: an aim is shown and a shot is played", async () => {
  const store = makeStore();
  const game = GAMES.pool;
  const host = hostFor(game, store);
  const { gameId } = await host.handle("create", ANN, { seats: [{ kind: "invite", profileId: BOB }] });
  const { state } = await host.handle("accept", BOB, { gameId });
  const who = [ANN, BOB][state.turnSeat];
  assert.equal((await host.handle("aim", who, { gameId, aim: { dx: 1000, dy: 0, power: 500 } })).ok, true);
  const shot = await host.handle("move", who, { gameId, seq: state.match.seq, move: { type: "shot", dx: 1000, dy: 0, power: 800, top: 0, side: 0 } });
  assert.equal(shot.ok, true, shot.message);
  assert.equal(shot.state.match.shots, 1);
  await reload(game, store, host, gameId);
});
