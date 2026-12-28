const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("./poolPhysics");
const R = require("./pool");
const { createTableCore } = require("./core");
const { seeded, table, toward } = require("./fixtures/poolTables");

const { poolGame } = R;
const random = seeded(1);

const play = (match, shot, seat = match.turn) => {
  const played = poolGame.move(match, seat, shot, random);
  assert.equal(played.error, undefined, played.message);
  return played;
};

// A ball near the top right corner and the cue ball straight behind it: with
// back spin the ball drops and the cue ball stays out.
const CUE = [1700, 300];
const NEAR = [1900, 100];
const pot = (match, more) => toward(match.balls[0], 2000, 0, 250, Object.assign({ top: -100 }, more || {}));
/** Balls of both groups out of the way, so that nobody is on the 8 by accident. */
const OTHERS = { 7: [300, 800], 15: [500, 800] };
const groups = ["solid", "stripe"];

test("a new match: the rack, the break behind the line, breakers take turns", () => {
  const one = poolGame.create({}, seeded(2), 1);
  assert.equal(one.phase, "break");
  assert.equal(one.inHand, "head");
  assert.equal(one.turn, 0);
  assert.equal(one.balls.filter(Boolean).length, 16);
  assert.equal(poolGame.create({}, seeded(2), 2).turn, 1);
  assert.equal(poolGame.create({}, seeded(2), 3).turn, 0);
  assert.equal(poolGame.actor(one), 0);
  assert.equal(poolGame.barely(one), true);
  assert.equal(poolGame.result(one), null);
  assert.deepEqual(poolGame.options({ anything: 1 }), {});
  assert.deepEqual(poolGame.scores(one), [0, 0]);
});

test("moves that are not shots are refused, and the match stays as it was", () => {
  const match = table({ 0: CUE, 1: NEAR, 8: [1000, 500], ...OTHERS });
  const before = JSON.stringify(match);
  const good = pot(match);
  const refuse = (move, error, seat = 0) => assert.equal(poolGame.move(match, seat, move, random).error, error);
  refuse(good, "bad_move", 1);
  refuse(null, "bad_move");
  refuse({ type: "dance" }, "bad_move");
  refuse({ type: "choose", choice: "play" }, "bad_move");
  refuse({ ...good, power: 0 }, "bad_power");
  refuse({ ...good, power: 1001 }, "bad_power");
  refuse({ ...good, power: 10.5 }, "bad_power");
  refuse({ ...good, dx: 0, dy: 0 }, "bad_aim");
  refuse({ ...good, dx: "100" }, "bad_aim");
  refuse({ ...good, top: 101 }, "bad_spin");
  refuse({ ...good, side: 0.5 }, "bad_spin");
  assert.equal(JSON.stringify(match), before);
  // A place sent without the cue ball in hand is ignored.
  assert.equal(play(match, { ...good, x: 10, y: 10 }).event.shot.x, undefined);
  assert.equal(JSON.stringify(match), before);
});

test("open table: the first legal pot gives the groups and another turn", () => {
  for (const [ball, mine, theirs] of [[1, "solid", "stripe"], [9, "stripe", "solid"]]) {
    const match = table({ 0: CUE, [ball]: NEAR, 8: [1000, 500], ...OTHERS });
    const { match: next, event } = play(match, pot(match));
    assert.equal(event.foul, null);
    assert.deepEqual(event.potted, [{ ball, pocket: 2 }]);
    assert.equal(event.group, mine);
    assert.deepEqual(next.groups, [mine, theirs]);
    assert.equal(event.again, true);
    assert.equal(next.turn, 0);
    assert.equal(next.seq, match.seq + 1);
    assert.deepEqual(event.from, match.balls);
  }
});

test("open table: touching the 8 first is a foul", () => {
  const match = table({ 0: [1400, 300], 8: [1600, 300], ...OTHERS });
  const { event, match: next } = play(match, toward([1400, 300], 1600, 300, 250));
  assert.equal(event.foul, "wrong_ball");
  assert.equal(next.turn, 1);
  assert.equal(next.inHand, "table");
});

test("potting only the other player's ball passes the turn, without a foul", () => {
  // Own ball first, which knocks the other group's ball in.
  const match = table({ 0: [1590, 410], 1: [1780, 220], 9: [1900, 100], 8: [1000, 500], 15: [500, 800] }, { groups });
  const { event, match: next } = play(match, toward([1590, 410], 2000, 0, 260, { top: -45 }));
  assert.equal(event.foul, null);
  assert.deepEqual(event.potted.map((p) => p.ball), [9]);
  assert.equal(event.again, false);
  assert.equal(next.turn, 1);
  assert.equal(next.inHand, null);
});

test("scratch, nothing touched, wrong ball, no cushion: ball in hand for the other", () => {
  const spots = { 0: [1000, 500], 1: [1300, 500], 9: [700, 500], 8: [1000, 800] };
  const cases = [
    ["no_hit", toward([1000, 500], 850, 1000, 100)],
    ["wrong_ball", toward([1000, 500], 700, 500, 250)],
    ["no_rail", toward([1000, 500], 1300, 500, 90)],
    ["scratch", toward([1000, 500], 1000, 0, 500)],
  ];
  for (const [foul, shot] of cases) {
    const match = table(spots, { groups });
    const { event, match: next } = play(match, shot);
    assert.equal(event.foul, foul);
    assert.equal(next.turn, 1, foul);
    assert.equal(next.inHand, "table", foul);
    assert.equal(next.phase, "play");
  }
});

test("a foul shot gives no group, and its balls stay down", () => {
  const match = table({ 0: CUE, 1: NEAR, 8: [1000, 500], ...OTHERS });
  // Follow through: the cue ball goes in after the ball.
  const { event, match: next } = play(match, pot(match, { top: 100 }));
  assert.equal(event.foul, "scratch");
  assert.deepEqual(event.potted.map((p) => p.ball).sort(), [0, 1]);
  assert.deepEqual(next.groups, [null, null]);
  assert.equal(next.balls[0], null);
  assert.equal(next.balls[1], null);
  assert.equal(next.turn, 1);
});

test("ball in hand: anywhere free, and it has to be put down after a scratch", () => {
  const match = table({ 1: NEAR, 8: [1000, 500], ...OTHERS }, { inHand: "table", turn: 1 });
  const shot = toward(CUE, 2000, 0, 250, { top: -100 });
  assert.equal(poolGame.move(match, 1, shot, random).error, "place_cue");
  assert.equal(poolGame.move(match, 1, { ...shot, x: 1000, y: 510 }, random).error, "bad_place");
  assert.equal(poolGame.move(match, 1, { ...shot, x: 10, y: 500 }, random).error, "bad_place");
  assert.equal(poolGame.move(match, 1, { ...shot, x: 1700.5, y: 300 }, random).error, "bad_place");
  const { event, match: next } = play(match, { ...shot, x: CUE[0], y: CUE[1] });
  assert.deepEqual(event.from[0], CUE);
  assert.equal(event.group, "solid");
  assert.deepEqual(next.groups, ["stripe", "solid"]);
  assert.equal(next.inHand, null);
});

test("the 8 after your group, into the pocket named, wins", () => {
  const match = table({ 0: CUE, 8: NEAR, 15: [500, 800] }, { groups });
  assert.equal(R.needOf(match, 0), "eight");
  assert.equal(poolGame.view(match).mustCall, true);
  assert.equal(poolGame.move(match, 0, pot(match), random).error, "call_pocket");
  assert.equal(poolGame.move(match, 0, pot(match, { call: 6 }), random).error, "call_pocket");
  const { match: next, event } = play(match, pot(match, { call: 2 }));
  assert.deepEqual([event.winner, event.reason], [0, "eight"]);
  assert.equal(next.phase, "over");
  assert.equal(poolGame.actor(next), null);
  assert.deepEqual(poolGame.result(next), { winner: 0, reason: "eight", scores: [8, 6] });
  assert.equal(poolGame.move(next, 0, pot(match, { call: 2 }), random).error, "bad_move");
});

test("the 8 in another pocket loses", () => {
  const match = table({ 0: CUE, 8: NEAR, 15: [500, 800] }, { groups });
  const { event } = play(match, pot(match, { call: 0 }));
  assert.deepEqual([event.winner, event.reason], [1, "eight_wrong_pocket"]);
});

test("the 8 with a scratch loses", () => {
  const match = table({ 0: CUE, 8: NEAR, 15: [500, 800] }, { groups });
  const { event } = play(match, pot(match, { call: 2, top: 100 }));
  assert.deepEqual([event.winner, event.reason], [1, "eight_foul"]);
});

test("the 8 before your group is cleared loses, also together with your last ball", () => {
  const early = table({ 0: CUE, 8: NEAR, ...OTHERS }, { groups });
  assert.deepEqual([play(early, pot(early)).event.winner, play(early, pot(early)).event.reason], [1, "eight_early"]);
  // The last solid knocks the 8 in: the group was not clear when the shot began.
  const together = table({ 0: [1590, 410], 1: [1780, 220], 8: [1900, 100], 15: [500, 800] }, { groups });
  const { event } = play(together, toward([1590, 410], 2000, 0, 300, { top: -100 }));
  assert.equal(event.winner, 1);
  assert.equal(event.reason, "eight_early");
});

test("on the 8, any other ball first is a foul", () => {
  const match = table({ 0: CUE, 9: NEAR, 8: [1000, 500] }, { groups });
  assert.equal(play(match, pot(match, { call: 0 })).event.foul, "wrong_ball");
});

const breaking = (spots, over) => table(spots, { phase: "break", inHand: "head", shots: 0, ...(over || {}) });

test("the break: the cue ball stays behind the line", () => {
  const match = poolGame.create({}, seeded(4), 1);
  const shot = toward([300, 400], 1500, 500, 1000);
  assert.equal(poolGame.move(match, 0, { ...shot, x: 900, y: 400 }, random).error, "bad_place");
  assert.equal(play(match, { ...shot, x: 300, y: 400 }).match.shots, 1);
  // Or from where it lies.
  assert.equal(play(match, toward(match.balls[0], 1500, 500, 1000)).event.type, "shot");
});

test("a full break is legal and leaves the table open", () => {
  const match = poolGame.create({}, seeded(4), 1);
  const { match: next, event } = play(match, toward(match.balls[0], 1500, 505, 1000));
  assert.equal(event.foul, null);
  assert.equal(next.phase, "play");
  assert.deepEqual(next.groups, [null, null]);
  const potted = event.potted.length > 0;
  assert.equal(event.again, potted);
  assert.equal(next.turn, potted ? 0 : 1);
});

test("a weak break: the other player takes the table, or racks and breaks", () => {
  const match = poolGame.create({}, seeded(4), 1);
  const { match: offered, event } = play(match, toward(match.balls[0], 1500, 500, 160));
  assert.equal(event.foul, "bad_break");
  assert.equal(offered.phase, "choose");
  assert.equal(offered.turn, 1);
  assert.equal(offered.inHand, null);
  assert.equal(poolGame.aimProblem(offered, 1, { dx: 100, dy: 0 }), null);
  assert.equal(poolGame.move(offered, 1, toward([500, 500], 1500, 500, 500), random).error, "bad_phase");
  assert.equal(poolGame.move(offered, 1, { type: "choose", choice: "cry" }, random).error, "bad_move");

  const taken = play(offered, { type: "choose", choice: "play" });
  assert.equal(taken.match.phase, "play");
  assert.equal(taken.match.turn, 1);
  assert.deepEqual(taken.match.balls, offered.balls);
  assert.deepEqual(taken.event, { type: "choose", seat: 1, choice: "play" });

  const again = play(offered, { type: "choose", choice: "rebreak" });
  assert.equal(again.match.phase, "break");
  assert.equal(again.match.turn, 1);
  assert.equal(again.match.breaker, 1);
  assert.equal(again.match.inHand, "head");
  assert.equal(again.match.balls.filter(Boolean).length, 16);
  assert.equal(again.match.seq, offered.seq + 1);
});

test("a scratch on the break: ball in hand behind the line", () => {
  const spots = { 0: [300, 300], 1: [1500, 500], 8: [1600, 500], 9: [1900, 100] };
  const match = breaking(spots);
  const { match: next, event } = play(match, toward([300, 300], 0, 0, 400));
  assert.equal(event.foul, "scratch");
  assert.equal(next.turn, 1);
  assert.equal(next.inHand, "head");
  assert.equal(next.balls[0], null);
  // The break was not legal either, so the other player may also rack again.
  assert.equal(next.phase, "choose");
  const taken = play(next, { type: "choose", choice: "play" }).match;
  const shot = toward([300, 300], 1500, 500, 500);
  assert.equal(poolGame.move(taken, 1, { ...shot, x: 900, y: 300 }, random).error, "bad_place");
  assert.equal(play(taken, { ...shot, x: 300, y: 300 }).event.type, "shot");
});

test("the 8 on the break is racked again, never a win or a loss", () => {
  const match = breaking({ 0: CUE, 8: NEAR, 1: [1000, 500] });
  const fine = play(match, pot(match));
  assert.equal(fine.event.rerack, true);
  assert.equal(fine.event.winner, null);
  assert.equal(fine.match.phase, "break");
  assert.equal(fine.match.turn, 0);
  assert.equal(fine.event.again, true);
  assert.equal(fine.match.balls.filter(Boolean).length, 16);
  assert.equal(fine.match.shots, 1);
  const foul = play(match, pot(match, { top: 100 }));
  assert.equal(foul.event.rerack, true);
  assert.equal(foul.event.foul, "scratch");
  assert.equal(foul.match.turn, 1);
  assert.equal(foul.match.breaker, 1);
});

test("aims: cleaned for the others, nonsense dropped", () => {
  const match = table({ 0: CUE, 1: NEAR, 8: [1000, 500], ...OTHERS });
  assert.deepEqual(poolGame.aimProblem(match, 0, { dx: 5, dy: -9, power: 400, top: 3, side: -3, x: 1, y: 2, junk: "x" }), {
    dx: 5, dy: -9, power: 400, top: 3, side: -3,
  });
  assert.deepEqual(poolGame.aimProblem({ ...match, inHand: "table" }, 0, { dx: 1, dy: 1, x: 40, y: 50, call: 3 }), {
    dx: 1, dy: 1, power: 0, top: 0, side: 0, x: 40, y: 50, call: 3,
  });
  assert.equal(poolGame.aimProblem(match, 1, { dx: 1, dy: 1 }), null);
  assert.equal(poolGame.aimProblem(match, 0, { dx: 1.5, dy: 1 }), null);
  assert.equal(poolGame.aimProblem(match, 0, null), null);
});

test("a saved match loads; a broken one does not", () => {
  const match = table({ 0: CUE, 1: NEAR, 8: [1000, 500], ...OTHERS });
  const saved = () => JSON.parse(JSON.stringify(match));
  assert.deepEqual(poolGame.load(saved()), match);
  assert.ok(poolGame.load(JSON.parse(JSON.stringify(poolGame.create({}, seeded(9), 1)))));
  const broken = [
    { balls: match.balls.slice(1) },
    { groups: ["solid", "solid"] },
    { groups: ["solid", null] },
    { phase: "lunch" },
    { turn: 2 },
    { seq: 0 },
    { inHand: "pocket" },
    { balls: match.balls.map((b, i) => (i === 8 ? null : b)) },
    { balls: match.balls.map((b, i) => (i === 0 ? null : b)) },
    { balls: match.balls.map((b, i) => (i === 1 ? [NaN, 1] : b)) },
    { phase: "over" },
  ];
  for (const change of broken) assert.equal(poolGame.load({ ...saved(), ...change }), null, JSON.stringify(change));
  assert.equal(poolGame.load(null), null);
});

// ------------------------------------------------------------ through the host

const host = () => {
  const sent = [];
  let time = 1000;
  const core = createTableCore({
    game: poolGame,
    random: seeded(8),
    now: () => time,
    emit: (target, event, payload) => sent.push({ target, event, payload }),
  });
  return { core, sent, later: (ms) => (time += ms) };
};

test("through the table host: create, move, stale, turn, aim, resign, rematch", () => {
  const { core, sent, later } = host();
  const ann = { socketId: "a" };
  const ben = { socketId: "b" };
  const made = core.handle("create", "ann", { seats: [{ kind: "invite", profileId: "ben", name: "Ben" }] }, ann);
  assert.equal(made.ok, true);
  assert.equal(made.state.status, "lobby");
  const id = made.gameId;
  const joined = core.handle("accept", "ben", { gameId: id }, ben);
  assert.equal(joined.state.status, "playing");
  assert.equal(joined.state.turnSeat, 0);
  const view = joined.state.match;
  assert.equal(view.phase, "break");
  const shot = toward(view.balls[0], 1500, 505, 160);

  assert.equal(core.handle("move", "ben", { gameId: id, seq: view.seq, move: shot }, ben).error, "not_your_turn");
  assert.equal(core.handle("move", "ann", { gameId: id, seq: view.seq + 5, move: shot }, ann).error, "stale");
  assert.equal(core.handle("move", "ann", { gameId: id, seq: view.seq, move: { ...shot, power: 0 } }, ann).error, "bad_power");

  later(100);
  assert.equal(core.handle("aim", "ben", { gameId: id, aim: { dx: 100, dy: 0 } }, ben).error, "not_your_turn");
  assert.equal(core.handle("aim", "ann", { gameId: id, aim: { dx: 100, dy: 0, power: 500 } }, ann).ok, true);
  const aim = sent.filter((m) => m.event === "pool:aim").pop();
  assert.equal(aim.target, `pool_${id}`);
  assert.deepEqual(aim.payload.aim, { dx: 100, dy: 0, power: 500, top: 0, side: 0 });

  const played = core.handle("move", "ann", { gameId: id, seq: view.seq, move: shot }, ann);
  assert.equal(played.ok, true);
  assert.equal(played.state.lastAction.event.type, "shot");
  assert.equal(played.state.lastAction.event.foul, "bad_break");
  assert.equal(core.handle("move", "ann", { gameId: id, seq: view.seq, move: shot }, ann).error, "stale");

  const chosen = core.handle("move", "ben", { gameId: id, seq: view.seq + 1, move: { type: "choose", choice: "rebreak" } }, ben);
  assert.equal(chosen.state.match.phase, "break");

  const over = core.handle("resign", "ben", { gameId: id }, ben);
  assert.equal(over.state.status, "ended");
  assert.deepEqual(over.state.result, { winner: 0, reason: "resigned", scores: [0, 0] });
  assert.deepEqual(over.state.wins, [1, 0]);

  assert.equal(core.handle("rematch", "ann", { gameId: id }, ann).state.status, "ended");
  const again = core.handle("rematch", "ben", { gameId: id }, ben);
  assert.equal(again.state.status, "playing");
  assert.equal(again.state.round, 2);
  assert.equal(again.state.turnSeat, 1, "the other player breaks");

  // Saved and brought back.
  const record = JSON.parse(JSON.stringify(core.toRecord(core.games.get(id))));
  const other = host().core;
  other.restore(record);
  assert.deepEqual(other.handle("state", "ann", { gameId: id }, ann).state.match, again.state.match);
});

test("against the computer the host's device sends its shots", () => {
  const { core } = host();
  const made = core.handle("create", "ann", { seats: [{ kind: "bot", level: "hard" }] }, { socketId: "a" });
  assert.equal(made.state.mode, "computer");
  const view = made.state.match;
  const shot = toward(view.balls[0], 1500, 500, 160);
  core.handle("move", "ann", { gameId: made.gameId, seq: view.seq, move: shot }, { socketId: "a" });
  // Seat 1 is the computer; its move comes from the same person.
  const reply = core.handle("move", "ann", { gameId: made.gameId, seq: view.seq + 1, move: { type: "choose", choice: "play" } }, { socketId: "a" });
  assert.equal(reply.ok, true);
});

