const test = require("node:test");
const assert = require("node:assert/strict");
const { createCarromCore } = require("./core");
const { PIECE_COUNT, openingPieces, simulate } = require("./physics");
const { BLACK, SOFT, WHITE, miss, shoot, tableWith } = require("./fixtures/tables");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
const CAT = "c".repeat(24);

let nextId = 0;
const setup = (options = {}) => {
  const sent = [];
  const saved = [];
  const clock = { t: 1000000 };
  const core = createCarromCore({
    emit: (target, event, payload) => sent.push({ target, event, payload }),
    hooks: { save: (g) => saved.push(core.toRecord(g)), ...(options.hooks || {}) },
    now: () => clock.t,
    random: options.random || (() => 0.1),
    newGameId: () => `game-${(nextId += 1)}`,
  });
  const profiles = new Map([
    [ANN, { fullName: "Ann", profilePic: "https://img/a.png", coverPic: "https://cover/a.png" }],
    [BOB, { fullName: "Bob", profilePic: "https://img/b.png" }],
  ]);
  const ask = (action, who, payload = {}, socketId = who[0]) => core.handle(action, who, payload, { socketId, profiles });
  const all = (event, target) => sent.filter((e) => e.event === event && (!target || e.target === target));
  const last = (event, target) => all(event, target).pop();
  /** Puts other pieces on the board of a running game (see fixtures/tables.js). */
  const lay = (gameId, table) => {
    const g = core.games.get(gameId);
    g.table = { ...tableWith({ variant: g.variant, ...table }), colors: g.table.colors, shots: g.table.shots };
  };
  return { core, sent, saved, clock, ask, all, last, lay };
};

/** What every kind of game needs: `turn(shot)` plays for whoever's turn it is. */
const running = (kit, gameId, host = ANN) => {
  const act = (action, who, payload = {}) => kit.ask(action, who, { ...payload, gameId });
  const state = () => act("state", host).state;
  const turn = (shot) => {
    const s = state();
    const player = s.players[s.turnSeat];
    const who = player.kind === "human" ? player.profileId : s.hostId;
    const result = act("shoot", who, { shots: s.shots, ...(shot || miss(s.turnSeat)) });
    assert.equal(result.ok, true, result.error);
    return result.state;
  };
  return { ...kit, gameId, act, state, turn, lay: (table) => kit.lay(gameId, table) };
};

/** An online game with Ann (white, host) and Bob (black), both at the board. */
const online = (extra = {}) => {
  const kit = setup();
  const created = kit.ask("create", ANN, { color: "w", opponent: { kind: "invite", profileId: BOB }, ...extra });
  assert.equal(created.state.status, "lobby");
  assert.equal(kit.ask("accept", BOB, { gameId: created.gameId }).ok, true);
  return running(kit, created.gameId);
};

const against = (kind, { color = "w", variant, ...opponent } = {}) => {
  const kit = setup();
  const created = kit.ask("create", ANN, { color, variant, opponent: { kind, ...opponent } });
  assert.equal(created.state.status, "playing");
  return running(kit, created.gameId);
};

/** A classic table where white (seat 0) wins with one soft shot. */
const ALMOST_WON = {
  row: [1],
  other: [10, 11],
  got: [[...WHITE.slice(1), 0], BLACK.slice(2)],
  queen: { at: "covered", seat: 0 },
};

// -------------------------------------------------------------- how a game starts

test("an invited connect gets the invite, accepts, and both see the game start", () => {
  const { ask, last, core } = setup();
  const created = ask("create", ANN, { color: "b", variant: "points", opponent: { kind: "invite", profileId: BOB } });
  assert.equal(created.state.mode, "online");
  assert.equal(created.state.variant, "points");
  assert.deepEqual(created.state.players.map((p) => [p.name, p.color, p.kind]), [["Ann", "b", "human"], ["Bob", "w", "open"]]);
  const invite = last("carrom:invite", `user_${BOB}`).payload;
  assert.deepEqual([invite.type, invite.name, invite.color, invite.variant], ["carrom_invite", "Ann", "w", "points"]);
  assert.deepEqual(ask("invites", BOB).invites.map((i) => i.gameId), [created.gameId]);

  // Somebody else with the link cannot take Bob's seat.
  assert.equal(ask("join", CAT, { gameId: created.gameId }).canJoin, false);
  assert.equal(ask("accept", CAT, { gameId: created.gameId }).error, "full");

  const accepted = ask("accept", BOB, { gameId: created.gameId });
  assert.equal(accepted.seat, 1);
  assert.equal(accepted.state.status, "playing");
  assert.equal(accepted.state.turnSeat, 1); // Bob is white
  assert.equal(accepted.state.players[1].avatar, "https://img/b.png");
  assert.deepEqual(ask("invites", BOB).invites, []);
  assert.equal(core.handle("accept", CAT, { gameId: created.gameId }, {}).error, "started");
});

test("an open game can be joined from its link by anyone", () => {
  const { ask } = setup();
  const { gameId } = ask("create", ANN, { opponent: { kind: "open" } });
  const visit = ask("join", CAT, { gameId });
  assert.equal(visit.seat, -1);
  assert.equal(visit.canJoin, true);
  assert.equal(ask("accept", CAT, { gameId, connect: { name: "Cat" } }).state.players[1].name, "Cat");
});

test("create: the computer and a friend on the same phone start at once, white first", () => {
  const bot = against("bot", { level: "hard", color: "b" }).state();
  assert.deepEqual([bot.mode, bot.variant, bot.turnSeat], ["computer", "classic", 1]);
  assert.deepEqual([bot.players[1].level, bot.players[1].profileId, bot.players[1].online], ["hard", "bot-1", true]);
  assert.deepEqual(bot.pieces, openingPieces());
  assert.deepEqual(bot.players.map((p) => [p.score, p.left]), [[0, 9], [0, 9]]);
  assert.deepEqual(bot.queen, { at: "board", seat: null });

  const local = against("local", { name: "Dad", variant: "points" }).state();
  assert.deepEqual([local.mode, local.variant, local.players[1].name], ["local", "points", "Dad"]);
  assert.deepEqual(local.players.map((p) => [p.score, p.left]), [[0, null], [0, null]]);

  const { ask } = setup({ random: () => 0.9 });
  const made = ask("create", ANN, { color: "random", variant: "<b>", opponent: { kind: "bot", level: "x" } }).state;
  assert.deepEqual([made.players[0].color, made.variant, made.players[1].level], ["b", "classic", "medium"]);
  assert.equal(ask("create", ANN, { opponent: { kind: "invite", profileId: ANN } }).error, "bad_request");
});

test("a waiting host can play the computer instead, or close the room", () => {
  const { ask, last } = setup();
  const { gameId } = ask("create", ANN, { opponent: { kind: "invite", profileId: BOB } });
  assert.equal(ask("start", BOB, { gameId }).error, "host_only");
  const s = ask("start", ANN, { gameId, level: "easy" }).state;
  assert.equal(s.status, "playing");
  assert.equal(s.mode, "computer");
  assert.deepEqual(ask("invites", BOB).invites, []);

  const other = ask("create", ANN, { opponent: { kind: "invite", profileId: BOB } });
  assert.equal(ask("leave", ANN, { gameId: other.gameId }).removed, true);
  assert.equal(last("carrom:game:removed").payload.gameId, other.gameId);
  assert.equal(ask("join", BOB, { gameId: other.gameId }).error, "not_found");
});

test("declining frees the seat, and the host can invite someone else", () => {
  const { ask } = setup();
  const { gameId } = ask("create", ANN, { color: "w", opponent: { kind: "invite", profileId: BOB } });
  ask("decline", BOB, { gameId });
  const s = ask("state", ANN, { gameId }).state;
  assert.equal(s.players[1].invited, null);
  assert.equal(s.lastAction.type, "declined");
  assert.equal(ask("invite", ANN, { gameId, to: CAT }).state.players[1].invited.profileId, CAT);
  assert.equal(ask("invites", CAT).invites.length, 1);
  assert.equal(ask("invite", BOB, { gameId, to: CAT }).error, "host_only");
});

// ------------------------------------------------------------------------- shots

test("only the player whose turn it is can shoot, and only a shot that is allowed", () => {
  const { act, state, last, gameId } = online();
  const shot = miss(0);
  assert.equal(act("shoot", BOB, miss(1)).error, "not_your_turn");
  assert.equal(act("shoot", CAT, shot).error, "not_member");
  const refused = act("shoot", ANN, { ...shot, x: 100 });
  assert.equal(refused.error, "bad_shot");
  assert.equal(refused.message, "The striker has to stand on your line.");
  assert.equal(refused.state.shots, 0); // so the client can go back to the real board
  assert.equal(act("shoot", ANN, { ...shot, dy: 10000 }).message, "Shoot away from your side of the board.");
  assert.equal(act("shoot", ANN, { ...shot, power: 5000 }).message, "That shot isn't allowed.");

  assert.equal(act("shoot", ANN, { shots: 0, ...shot }).ok, true);
  const seen = last("carrom:state", `carrom_${gameId}`).payload;
  assert.equal(seen.turnSeat, 1);
  assert.equal(seen.shots, 1);
  // The same shot sent twice (a retry after a lost answer) changes nothing.
  const again = act("shoot", ANN, { shots: 0, ...shot });
  assert.equal(again.error, "stale");
  assert.equal(again.state.shots, 1);
  assert.equal(state().shots, 1);
});

test("a shot travels as a few numbers from which every device gets the same board", () => {
  const { act, last } = online();
  const shot = { x: 480, dx: 700, dy: -9900, power: 940 };
  act("shoot", ANN, { shots: 0, ...shot, extra: "ignored" });
  const state = JSON.parse(JSON.stringify(last("carrom:state").payload)); // as it arrives
  const action = state.lastAction;
  assert.deepEqual([action.type, action.seat, action.shots, action.end], ["shot", 0, 1, null]);
  assert.deepEqual(action.shot, shot);
  assert.deepEqual(action.from, openingPieces());
  const sim = simulate(action.from, action.shot, action.seat);
  assert.deepEqual(action.outcome.potted, sim.potted);
  assert.equal(action.outcome.returned.length, 0);
  assert.deepEqual(state.pieces, sim.pieces);
});

test("pocketing your own piece keeps the turn and shows in the score", () => {
  const { lay, turn } = online();
  lay({ row: [1], other: [0, 2, 10] });
  const s = turn(shoot(0, SOFT));
  assert.equal(s.turnSeat, 0);
  assert.equal(s.pieces[1], null);
  assert.deepEqual(s.got, [[1], []]);
  assert.deepEqual(s.players.map((p) => [p.score, p.left]), [[1, 1], [0, 1]]);
  assert.equal(turn().turnSeat, 1);
});

test("clearing the board ends the game and counts a win", () => {
  const { lay, turn, act } = online();
  lay(ALMOST_WON);
  const s = turn(shoot(0, SOFT));
  assert.equal(s.status, "ended");
  assert.equal(s.gameEnded, true);
  assert.deepEqual(s.result, { winner: 0, reason: "cleared", points: 5 });
  assert.deepEqual(s.score, { wins: [1, 0], draws: 0 });
  assert.deepEqual(s.lastAction.end, s.result);
  assert.equal(act("shoot", ANN, miss(0)).error, "not_playing");
});

test("a gift counts for the player who got it", () => {
  const { lay, turn } = online();
  lay({ row: [10], other: [1, 2], got: [WHITE.slice(2), [...BLACK.slice(1), 0]], queen: { at: "covered", seat: 1 } });
  const s = turn(shoot(0, SOFT));
  assert.deepEqual(s.result, { winner: 1, reason: "gift", points: 5 });
  assert.deepEqual(s.score.wins, [0, 1]);
});

test("the points game ends at 160", () => {
  const { lay, turn } = online({ variant: "points" });
  lay({ row: [1], other: [0, 2], got: [WHITE.slice(2), BLACK] });
  assert.deepEqual(turn(shoot(0, SOFT)).result, { winner: 0, reason: "points", points: 160 });
});

test("a game in which both keep missing ends by itself, with no winner", () => {
  const { core, gameId, turn } = online();
  core.games.get(gameId).table.shots = 799;
  const s = turn();
  assert.deepEqual(s.result, { winner: null, reason: "too_long", points: 0 });
  assert.deepEqual(s.score, { wins: [0, 0], draws: 1 });
});

// --------------------------------------------------------------------------- aim

test("the other player sees where you aim, and nothing else changes", () => {
  const { act, all, state, saved, gameId } = online();
  const before = JSON.stringify(state());
  const writes = saved.length;
  assert.equal(act("aim", ANN, { x: 420 }).ok, true);
  assert.deepEqual(all("carrom:aim").map((e) => [e.target, e.payload]), [
    [`carrom_${gameId}`, { gameId, seat: 0, shots: 0, x: 420 }],
  ]);
  assert.equal(JSON.stringify(state()), before);
  assert.equal(saved.length, writes);
});

test("aims are passed on at most so often, with a direction only when it makes sense", () => {
  const { act, all, clock } = online();
  const good = { x: 420, dx: 100, dy: -9999, power: 300 };
  act("aim", ANN, good);
  act("aim", ANN, { ...good, x: 421 }); // at the same moment: dropped, without an error
  clock.t += 69;
  assert.equal(act("aim", ANN, { ...good, x: 422 }).ok, true);
  clock.t += 1;
  act("aim", ANN, { ...good, x: 423 });
  assert.deepEqual(all("carrom:aim").map((e) => e.payload.x), [420, 423]);
  assert.deepEqual([all("carrom:aim")[1].payload.dx, all("carrom:aim")[1].payload.power], [100, 300]);

  // The striker's place still counts when the rest can't be a shot.
  for (const bad of [{ dx: 0, dy: 0 }, { dx: "1" }, { dy: 9999 }, { power: 0 }, { power: undefined }]) {
    clock.t += 100;
    act("aim", ANN, { ...good, ...bad });
    const { payload } = all("carrom:aim").pop();
    assert.deepEqual(Object.keys(payload), ["gameId", "seat", "shots", "x"], JSON.stringify(bad));
  }
});

test("aims that mean nothing are not passed on", () => {
  const { act, all, clock } = online();
  const refused = (who, payload) => {
    clock.t += 100;
    assert.equal(act("aim", who, payload).ok, false);
  };
  refused(BOB, { x: 500 }); // not his turn
  refused(CAT, { x: 500 });
  for (const x of [undefined, "500", 5, 420.5, NaN, {}]) refused(ANN, { x });
  act("pause", BOB);
  refused(ANN, { x: 500 });
  assert.equal(all("carrom:aim").length, 0);

  // Nobody else is there to see it.
  for (const kind of ["bot", "local"]) {
    const alone = against(kind);
    assert.equal(alone.act("aim", ANN, { x: 500 }).ok, true);
    assert.equal(alone.all("carrom:aim").length, 0);
  }
});

// ------------------------------------------------------------ the end and the next

test("resigning, and leaving a running game, give the win to the other side", () => {
  const first = online();
  first.turn();
  assert.deepEqual(first.act("resign", ANN).state.result, { winner: 1, reason: "resigned", points: 0 });

  const second = online();
  second.turn();
  second.turn();
  assert.equal(second.act("leave", BOB).ok, true);
  assert.deepEqual(second.state().result, { winner: 0, reason: "left", points: 0 });

  const early = online();
  early.act("leave", BOB);
  assert.equal(early.state().result.reason, "aborted");
  assert.deepEqual(early.state().score, { wins: [0, 0], draws: 0 });
});

test("a rematch needs both players, swaps the colours and keeps the score", () => {
  const { act, state, turn, last } = online({ variant: "points" });
  turn();
  assert.equal(act("rematch", ANN).error, "not_ended");
  act("resign", BOB);
  assert.equal(act("rematch", ANN).state.rematch.seat, 0);
  assert.equal(state().status, "ended");
  const s = act("answer", BOB, { what: "rematch", yes: true }).state;
  assert.equal(s.status, "playing");
  assert.equal(s.round, 2);
  assert.equal(s.shots, 0);
  assert.equal(s.variant, "points");
  assert.deepEqual(s.pieces, openingPieces());
  assert.deepEqual(s.players.map((p) => p.color), ["b", "w"]);
  assert.equal(s.turnSeat, 1); // Bob is white now, so he begins
  assert.deepEqual(s.score, { wins: [1, 0], draws: 0 });
  assert.equal(act("restart", ANN).error, "unsupported");

  // Asking while the other one is gone sends them an invitation.
  act("resign", ANN);
  act("away", BOB);
  act("rematch", ANN);
  assert.equal(last("carrom:invite", `user_${BOB}`).payload.reinvite, true);
});

test("a rematch can be turned down or taken back, and two requests are a yes", () => {
  const { act, state } = online();
  act("resign", BOB);
  act("rematch", ANN);
  assert.equal(act("rematch", ANN).state.rematch.seat, 0); // twice changes nothing
  assert.equal(act("answer", BOB, { what: "rematch", yes: false }).state.lastAction.type, "rematch_declined");
  assert.equal(state().rematch, null);
  act("rematch", BOB);
  assert.equal(act("answer", BOB, { what: "rematch", yes: false }).state.lastAction.type, "rematch_withdrawn");
  assert.equal(act("answer", ANN, { what: "rematch", yes: true }).state.status, "ended"); // nothing to answer
  act("rematch", BOB);
  assert.equal(act("rematch", ANN).state.status, "playing");
  assert.equal(act("answer", ANN, { what: "draw", yes: true }).error, "bad_request");
});

test("a rematch asked from somebody who is gone: the invitation answers it, or goes when it is taken back", () => {
  const { act, state, core, gameId } = online();
  act("resign", BOB);
  act("away", BOB);
  act("rematch", ANN);
  assert.equal(core.games.get(gameId).invites.has(BOB), true);
  act("decline", BOB);
  assert.equal(state().rematch, null);
  assert.deepEqual([state().lastAction.type, state().lastAction.seat], ["rematch_declined", 1]);
  assert.equal(core.games.get(gameId).invites.has(BOB), false);

  act("rematch", ANN);
  act("answer", ANN, { what: "rematch", yes: false });
  assert.equal(state().lastAction.type, "rematch_withdrawn");
  assert.equal(core.games.get(gameId).invites.has(BOB), false);
});

test("against the computer: the player's device sends its shots too", () => {
  const { act, turn, state, lay } = against("bot", { level: "hard" });
  turn();
  assert.equal(state().turnSeat, 1);
  lay({ turn: 1, row: [10], other: [0, 1, 11] });
  turn(shoot(1, SOFT)); // the computer's shot, sent by the same person
  assert.deepEqual([state().players[1].score, state().turnSeat], [1, 1]);
  act("updateSeat", ANN, { playerIndex: 1, level: "easy" });
  assert.deepEqual([state().players[1].level, state().players[1].name], ["easy", "Computer (Easy)"]);
  act("updateSeat", ANN, { playerIndex: 1, name: "Robo" });
  act("updateSeat", ANN, { playerIndex: 1, level: "medium" });
  assert.equal(state().players[1].name, "Robo");
  const fresh = act("restart", ANN).state;
  assert.deepEqual([fresh.shots, fresh.players[0].color, fresh.players[1].score], [0, "w", 0]);
  assert.equal(act("resign", ANN).state.result.winner, 1);
  const next = act("rematch", ANN).state; // no need to ask anybody
  assert.deepEqual([next.status, next.players[0].color, next.turnSeat], ["playing", "b", 1]);
});

test("two people on one phone: one person's account plays both sides", () => {
  const { act, turn, state } = against("local", { name: "Dad" });
  turn();
  assert.equal(state().turnSeat, 1);
  turn();
  turn();
  assert.equal(act("resign", ANN).state.result.winner, 0); // the one whose turn it is gives up
  assert.equal(act("leave", ANN).ok, true);
});

// ------------------------------------------------------------- pauses and absences

test("a paused game does not move until it is resumed", () => {
  const { act, state } = online();
  act("pause", BOB);
  assert.equal(state().paused, true);
  assert.equal(state().pausedBy.name, "Bob");
  assert.equal(act("shoot", ANN, miss(0)).error, "paused");
  act("resume", ANN);
  assert.equal(act("shoot", ANN, miss(0)).ok, true);
  assert.equal(act("pause", CAT).error, "not_member");
});

test("presence: quiet players show as away, and only then can the computer take over", () => {
  const { act, state, clock, core, last, turn } = online();
  turn();
  assert.equal(state().players[1].online, true);
  assert.equal(act("replaceBot", ANN).error, "still_here");
  clock.t += 20000;
  act("presence", ANN);
  core.sweep();
  assert.equal(state().players[1].isOffline, true);
  assert.equal(act("reinvite", ANN).sent, 1);
  const s = act("replaceBot", ANN, { level: "easy" }).state;
  assert.equal(s.mode, "computer");
  assert.equal(s.players[1].isBot, true);
  assert.equal(s.shots, 1); // the same game goes on
  assert.equal(last("carrom:seat:replaced", `user_${BOB}`).payload.seat, 1);
  assert.equal(act("shoot", BOB, miss(1)).error, "not_member");
  assert.equal(act("shoot", ANN, miss(1)).ok, true);
});

test("the computer can also take over for the host; the guest then owns the game", () => {
  const { act, clock } = online();
  clock.t += 20000;
  act("presence", BOB);
  const s = act("replaceBot", BOB).state;
  assert.equal(s.hostId, BOB);
  assert.equal(s.players[0].isBot, true);
  assert.equal(act("shoot", BOB, miss(0)).ok, true); // the computer's shot
  assert.equal(act("shoot", BOB, miss(1)).ok, true); // Bob's own
});

// ------------------------------------------------------------------------- saving

test("a saved game comes back exactly, with a queen that still has to be covered", () => {
  const first = online();
  first.turn();
  first.turn();
  first.lay({ row: [0, 1], other: [2, 10], got: [[3, 4], [11]] });
  first.turn(shoot(0, SOFT));
  first.act("pause", BOB);
  const before = first.state();
  assert.deepEqual(before.queen, { at: "held", seat: 0 });
  const record = JSON.parse(JSON.stringify(first.saved.at(-1)));

  const second = setup({ random: () => 0.7 });
  second.core.restore(record);
  const after = second.ask("join", ANN, { gameId: first.gameId }).state;
  for (const key of ["pieces", "got", "queen", "shots", "turnSeat", "variant", "score", "round"]) {
    assert.deepEqual(after[key], before[key], key);
  }
  assert.notEqual(after.epoch, before.epoch);
  assert.ok(after.version > before.version);
  assert.equal(after.paused, true);
  assert.equal(after.players[0].online, true);
  assert.equal(after.players[1].isOffline, true);

  // The next shot still has to cover her, and doesn't.
  second.ask("resume", ANN, { gameId: first.gameId });
  const missed = second.ask("shoot", ANN, { gameId: first.gameId, shots: 3, ...miss(0) }).state;
  assert.equal(missed.lastAction.outcome.queen, "returned");
  assert.ok(missed.pieces[0]);
  assert.equal(missed.turnSeat, 1);
});

test("an invitation and a result survive too", () => {
  const waiting = setup();
  const { gameId } = waiting.ask("create", ANN, { opponent: { kind: "invite", profileId: BOB } });
  const later = setup();
  later.core.restore(JSON.parse(JSON.stringify(waiting.saved.at(-1))));
  assert.deepEqual(later.ask("invites", BOB).invites.map((i) => i.gameId), [gameId]);
  assert.equal(later.ask("accept", BOB, { gameId }).state.status, "playing");

  const done = online();
  done.lay(ALMOST_WON);
  done.turn(shoot(0, SOFT));
  const again = setup();
  again.core.restore(JSON.parse(JSON.stringify(done.saved.at(-1))));
  const s = again.ask("join", BOB, { gameId: done.gameId }).state;
  assert.deepEqual([s.status, s.result, s.score.wins], ["ended", { winner: 0, reason: "cleared", points: 5 }, [1, 0]]);
});

test("rubbish in a saved game gives a game that can be played, never a crash", () => {
  const good = online();
  good.turn();
  const record = () => JSON.parse(JSON.stringify(good.saved.at(-1)));
  const restored = (change) => {
    const row = record();
    change(row);
    const kit = setup();
    kit.core.restore(row);
    const { state } = kit.ask("state", ANN, { gameId: row.gameId });
    assert.equal(state.pieces.length, PIECE_COUNT);
    // Whoever's turn it is can still shoot.
    if (state.status === "playing" && !state.players.some((p) => p.isOpen)) {
      assert.equal(kit.ask("shoot", state.players[state.turnSeat].profileId, { gameId: row.gameId, ...miss(state.turnSeat) }).ok, true);
    }
    return state;
  };
  const table = (change) => restored((row) => change(row.data.table));

  assert.equal(restored((row) => (row.data = null)).status, "lobby");
  assert.equal(restored((row) => (row.data.seats = [null, 5])).players[1].isOpen, true);
  assert.deepEqual(restored((row) => (row.data.seats[1].color = "w")).players.map((p) => p.color), ["w", "b"]);
  assert.equal(restored((row) => (row.data.status = "x")).status, "lobby");
  assert.equal(restored((row) => delete row.data.table).shots, 0);
  assert.equal(restored((row) => (row.data.variant = "x")).variant, "classic");
  for (const spot of ["x", [1], [1, 2, 3], [-1, 5], [5, 2000], [null, 5], {}]) {
    assert.deepEqual(table((t) => (t.pieces[4] = spot)).pieces, openingPieces(), JSON.stringify(spot));
  }
  assert.deepEqual(table((t) => t.pieces.pop()).pieces, openingPieces());

  const counted = table((t) => {
    t.pieces[1] = null;
    t.pieces[2] = null;
    t.got = [[1, 1, 3, 99, "2", 2], [2, null, 0]]; // twice, still on the board, unknown
  });
  assert.deepEqual(counted.got, [[1, 2], []]);
  assert.deepEqual(table((t) => (t.got = "x")).got, [[], []]);
  // A queen that is neither on the board nor with anybody comes back.
  const lost = table((t) => {
    t.pieces[0] = null;
    t.got = [[0], []];
    t.queen = { at: "covered", seat: 7 };
  });
  assert.ok(lost.pieces[0]);
  assert.deepEqual([lost.queen, lost.got], [{ at: "board", seat: null }, [[], []]]);
  assert.deepEqual(table((t) => (t.queen = { at: "held", seat: 1 })).queen, { at: "board", seat: null });
  assert.equal(table((t) => (t.shots = "x")).shots, 0);
  assert.equal(table((t) => (t.turn = "x")).turnSeat, 0);
});

test("savedSummary shows a game that is only in the database", () => {
  const kit = online({ variant: "points" });
  kit.lay({ row: [1], other: [0, 2], got: [[3], [10, 11]] });
  kit.turn(shoot(0, SOFT));
  kit.act("pause", ANN);
  const record = JSON.parse(JSON.stringify(kit.saved.at(-1)));
  const other = setup();
  const listed = other.core.savedSummary(record, BOB);
  assert.deepEqual([listed.status, listed.mode, listed.mySeat, listed.isHost], ["playing", "online", 1, false]);
  assert.deepEqual([listed.shots, listed.turnSeat, listed.variant, listed.paused], [1, 0, "points", true]);
  assert.deepEqual(listed.players.map((p) => [p.name, p.score]), [["Ann", 40], ["Bob", 20]]);
  assert.deepEqual(listed.pieces, kit.state().pieces);
  // The same shape as a game that is in memory.
  const live = kit.ask("games", BOB).games[0];
  assert.deepEqual(Object.keys(listed).sort(), Object.keys(live).sort());

  const empty = other.core.savedSummary({ gameId: "x", host: ANN, data: { seats: [null], table: 5 } }, ANN);
  assert.deepEqual([empty.status, empty.mySeat, empty.pieces.length], ["lobby", -1, PIECE_COUNT]);
  assert.equal(other.core.savedSummary({ gameId: "x", host: ANN, data: null }, ANN).players.length, 0);
});

test("your games lists what you can go back to", () => {
  const { ask } = setup();
  const one = ask("create", ANN, { opponent: { kind: "bot" } }).gameId;
  ask("create", ANN, { opponent: { kind: "local" } });
  assert.equal(ask("games", ANN).games.length, 2);
  assert.equal(ask("games", BOB).games.length, 0);
  ask("leave", ANN, { gameId: one });
  assert.equal(ask("games", ANN).games.length, 1);
});

test("a nearby game describes itself, and ends for everyone when its host goes", () => {
  const { core, gameId, last } = online({ variant: "points" });
  const seen = core.describe(gameId, BOB);
  assert.deepEqual([seen.hostName, seen.joined, seen.open, seen.variant, seen.member], ["Ann", 2, 0, "points", true]);
  assert.equal(core.describe("nope", BOB), null);
  core.shutdown();
  assert.equal(last("carrom:game:removed", `carrom_${gameId}`).payload.reason, "host_left");
  assert.equal(core.games.size, 0);
});

test("nonsense from a client is answered, never thrown", () => {
  const { core, ask } = setup();
  assert.equal(core.handle("create", "", {}).error, "auth");
  assert.equal(core.handle("toString", ANN, {}).error, "unknown_action");
  assert.equal(core.handle("shoot", ANN, null).error, "not_found");
  const { gameId } = ask("create", ANN, { color: "w", opponent: { kind: "bot", level: "<b>" } });
  assert.equal(ask("shoot", ANN, { gameId, x: { a: 1 }, dx: null }).error, "bad_shot");
  assert.equal(ask("shoot", ANN, { gameId, shots: "x", ...miss(0) }).error, "stale");
  assert.equal(ask("answer", ANN, { gameId, what: "constructor", yes: true }).error, "bad_request");
  assert.equal(ask("updateSeat", ANN, { gameId, playerIndex: "x" }).error, "bad_request");
  assert.equal(ask("updateSeat", ANN, { gameId, playerIndex: 0, name: "Me" }).error, "bad_request");
});
