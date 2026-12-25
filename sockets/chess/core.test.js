const test = require("node:test");
const assert = require("node:assert/strict");
const { Chess } = require("chess.js");
const { createChessCore } = require("./core");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
const CAT = "c".repeat(24);

let nextId = 0;
const setup = (options = {}) => {
  const sent = [];
  const saved = [];
  const clock = { t: 1000000 };
  const core = createChessCore({
    Chess,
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
  const last = (event, target) =>
    [...sent].reverse().find((e) => e.event === event && (!target || e.target === target));
  return { core, sent, saved, clock, ask, last };
};

/** An online game with Ann (white, host) and Bob (black), both at the board. */
const online = (options) => {
  const kit = setup(options);
  const created = kit.ask("create", ANN, { color: "w", opponent: { kind: "invite", profileId: BOB } });
  const gameId = created.gameId;
  assert.equal(created.state.status, "lobby");
  const accepted = kit.ask("accept", BOB, { gameId });
  assert.equal(accepted.ok, true);
  const act = (action, who, payload = {}) => kit.ask(action, who, { ...payload, gameId });
  const state = () => act("state", ANN).state;
  /** Plays moves written like "e2e4", each by whoever's turn it is. */
  const play = (...moves) => {
    moves.forEach((text) => {
      const s = state();
      const who = s.players[s.turnSeat].profileId;
      const result = act("move", who, { ply: s.ply, from: text.slice(0, 2), to: text.slice(2, 4), promotion: text[4] });
      assert.equal(result.ok, true, `${text}: ${result.error}`);
    });
    return state();
  };
  return { ...kit, gameId, act, state, play };
};

const against = (kind, extra = {}) => {
  const kit = setup();
  const created = kit.ask("create", ANN, { color: extra.color || "w", opponent: { kind, ...extra } });
  const gameId = created.gameId;
  const act = (action, payload = {}) => kit.ask(action, ANN, { ...payload, gameId });
  const play = (...moves) => {
    let result;
    moves.forEach((text) => {
      result = act("move", { from: text.slice(0, 2), to: text.slice(2, 4), promotion: text[4] });
      assert.equal(result.ok, true, `${text}: ${result.error}`);
    });
    return result.state;
  };
  return { ...kit, gameId, act, play, state: () => act("state").state };
};

test("an invited connect gets the invite, accepts, and both see the game start", () => {
  const { ask, last, core } = setup();
  const created = ask("create", ANN, { color: "b", opponent: { kind: "invite", profileId: BOB } });
  assert.equal(created.state.mode, "online");
  assert.deepEqual(created.state.players.map((p) => [p.name, p.color, p.kind]), [["Ann", "b", "human"], ["Bob", "w", "open"]]);
  const invite = last("chess:invite", `user_${BOB}`).payload;
  assert.equal(invite.name, "Ann");
  assert.equal(invite.color, "w");
  assert.deepEqual(ask("invites", BOB).invites.map((i) => i.gameId), [created.gameId]);

  // Somebody else with the link cannot take Bob's seat.
  assert.equal(ask("join", CAT, { gameId: created.gameId }).canJoin, false);
  assert.equal(ask("accept", CAT, { gameId: created.gameId }).error, "full");

  const accepted = ask("accept", BOB, { gameId: created.gameId });
  assert.equal(accepted.seat, 1);
  assert.equal(accepted.state.status, "playing");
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

test("only the player whose turn it is can move, and only by the rules", () => {
  const { act, state, last, gameId } = online();
  assert.equal(act("move", BOB, { from: "e7", to: "e5" }).error, "not_your_turn");
  assert.equal(act("move", CAT, { from: "e2", to: "e4" }).error, "not_member");
  assert.equal(act("move", ANN, { from: "e2", to: "e5" }).error, "illegal_move");
  const moved = act("move", ANN, { ply: 0, from: "e2", to: "e4" });
  assert.equal(moved.ok, true);
  const seen = last("chess:state", `chess_${gameId}`).payload;
  assert.equal(seen.lastAction.type, "move");
  assert.deepEqual([seen.lastAction.from, seen.lastAction.to, seen.lastAction.san], ["e2", "e4", "e4"]);
  assert.equal(seen.turn, "b");
  // The same move sent twice (a retry after a lost answer) changes nothing.
  const again = act("move", ANN, { ply: 0, from: "e2", to: "e4" });
  assert.equal(again.error, "stale");
  assert.equal(again.state.ply, 1);
  assert.equal(state().ply, 1);
});

test("checkmate ends the game and counts a win", () => {
  const { play, act } = online();
  const s = play("f2f3", "e7e5", "g2g4", "d8h4");
  assert.equal(s.status, "ended");
  assert.deepEqual(s.result, { winner: "b", seat: 1, reason: "checkmate" });
  assert.deepEqual(s.score, { wins: [0, 1], draws: 0 });
  assert.equal(s.lastAction.end.reason, "checkmate");
  assert.equal(act("move", ANN, { from: "a2", to: "a3" }).error, "not_playing");
});

test("castling, en passant and promotion travel in the move", () => {
  const { play, state } = online();
  play("e2e4", "a7a6", "e4e5", "d7d5", "e5d6");
  assert.equal(state().lastAction.flags, "e");
  assert.equal(state().lastMove.captured, "p");
  play("g8f6", "g1f3", "g7g6", "f1e2", "f8g7", "e1g1");
  assert.equal(state().lastMove.san, "O-O");
  play("e8g8", "d6c7", "a6a5", "c7b8q");
  assert.equal(state().lastMove.promotion, "q");
  assert.equal(state().lastMove.captured, "n");
});

test("draws: stalemate, repetition and too little material end the game by themselves", () => {
  const { play } = online();
  const back = ["g1f3", "g8f6", "f3g1", "f6g8"];
  const s = play(...back, ...back);
  assert.deepEqual(s.result, { winner: null, seat: null, reason: "repetition" });
  assert.deepEqual(s.score, { wins: [0, 0], draws: 1 });

  const quick = online();
  const mate = quick.play(
    "e2e3", "a7a5", "d1h5", "a8a6", "h5a5", "h7h5", "h2h4", "a6h6", "a5c7", "f7f6",
    "c7d7", "e8f7", "d7b7", "d8d3", "b7b8", "d3h7", "b8c8", "f7g6", "c8e6",
  );
  assert.equal(mate.result.reason, "stalemate");
});

test("a draw offer is accepted, refused, or dropped by a move", () => {
  const { act, state, play } = online();
  play("e2e4");
  assert.equal(act("draw", ANN).state.drawOffer.seat, 0);
  assert.equal(act("answer", BOB, { what: "draw", yes: false }).state.drawOffer, null);
  assert.equal(act("draw", ANN).error, "too_soon");
  play("e7e5");
  assert.equal(act("draw", ANN).ok, true);
  play("g1f3"); // the one who offered may still move
  assert.equal(state().drawOffer.seat, 0);
  play("b8c6"); // moving on is a no
  assert.equal(state().drawOffer, null);
  act("draw", BOB);
  assert.deepEqual(act("draw", ANN).state.result, { winner: null, seat: null, reason: "agreed" });
});

test("taking back a move needs a yes from another person", () => {
  const { act, state, play } = online();
  assert.equal(act("undo", ANN).error, "nothing");
  play("e2e4");
  assert.equal(act("undo", BOB).error, "nothing");
  assert.equal(act("undo", ANN).state.takeback.seat, 0);
  assert.equal(state().ply, 1);
  assert.equal(act("answer", BOB, { what: "takeback", yes: true }).state.ply, 0);
  play("d2d4", "d7d5");
  act("undo", ANN); // Ann is to move again: her move and Bob's reply go back
  const s = act("answer", BOB, { what: "takeback", yes: true }).state;
  assert.equal(s.ply, 0);
  assert.equal(s.turn, "w");
  assert.equal(s.lastAction.plies, 2);
  play("d2d4");
  act("undo", ANN);
  play("d7d5");
  assert.equal(state().takeback, null);
});

test("resigning, and leaving a running game, give the win to the other side", () => {
  const first = online();
  first.play("e2e4", "e7e5");
  assert.deepEqual(first.act("resign", ANN).state.result, { winner: "b", seat: 1, reason: "resigned" });

  const second = online();
  second.play("e2e4", "e7e5");
  assert.equal(second.act("leave", BOB).ok, true);
  assert.deepEqual(second.state().result, { winner: "w", seat: 0, reason: "left" });

  const early = online();
  early.act("leave", BOB);
  assert.equal(early.state().result.reason, "aborted");
  assert.deepEqual(early.state().score, { wins: [0, 0], draws: 0 });
});

test("a rematch needs both players, swaps the colours and keeps the score", () => {
  const { act, state, play, last } = online();
  play("e2e4", "e7e5");
  assert.equal(act("rematch", ANN).error, "not_ended");
  act("resign", BOB);
  assert.equal(act("rematch", ANN).state.rematch.seat, 0);
  assert.equal(state().status, "ended");
  const s = act("answer", BOB, { what: "rematch", yes: true }).state;
  assert.equal(s.status, "playing");
  assert.equal(s.round, 2);
  assert.equal(s.ply, 0);
  assert.deepEqual(s.players.map((p) => p.color), ["b", "w"]);
  assert.deepEqual(s.score, { wins: [1, 0], draws: 0 });
  assert.equal(act("restart", ANN).error, "unsupported");

  // Asking while the other one is gone sends them an invitation.
  act("resign", ANN);
  act("away", BOB);
  act("rematch", ANN);
  assert.equal(last("chess:invite", `user_${BOB}`).payload.reinvite, true);
});

test("against the computer: the player's device plays its moves and may take back freely", () => {
  const { act, play, state } = against("bot", { level: "hard" });
  assert.equal(state().mode, "computer");
  assert.equal(state().players[1].level, "hard");
  play("e2e4");
  assert.equal(state().turnSeat, 1);
  play("e7e5"); // the computer's move, sent by the same person
  assert.equal(act("undo").state.ply, 0); // both moves go back
  play("d2d4");
  assert.equal(act("undo").state.ply, 0); // the computer had not answered yet
  assert.equal(act("undo").error, "nothing");
  assert.equal(act("draw").error, "unsupported");
  play("e2e4", "e7e5");
  act("updateSeat", { playerIndex: 1, level: "easy" });
  assert.deepEqual([state().players[1].level, state().players[1].name], ["easy", "Computer (Easy)"]);
  act("updateSeat", { playerIndex: 1, name: "Robo" });
  act("updateSeat", { playerIndex: 1, level: "medium" });
  assert.equal(state().players[1].name, "Robo");
  assert.equal(act("restart").state.ply, 0);
  assert.equal(state().players[0].color, "w");
  play("e2e4", "e7e5");
  act("resign");
  assert.equal(act("rematch").state.players[0].color, "b");
});

test("playing black, the computer's first move cannot be taken back", () => {
  const { act, play } = against("bot", { color: "b" });
  play("e2e4");
  assert.equal(act("undo").error, "nothing");
});

test("two people on one phone: one person's account plays both sides", () => {
  const { act, play, state } = against("local", { name: "Dad" });
  assert.equal(state().players[1].name, "Dad");
  play("e2e4", "e7e5", "g1f3");
  assert.equal(act("undo").state.ply, 2); // one move at a time
  assert.equal(act("resign").state.result.winner, "b"); // the side to move gives up
  act("rematch");
  play("e2e4");
  assert.equal(act("draw").state.result.reason, "agreed");
});

test("a paused game does not move until it is resumed", () => {
  const { act, state } = online();
  act("pause", BOB);
  assert.equal(state().paused, true);
  assert.equal(state().pausedBy.name, "Bob");
  assert.equal(act("move", ANN, { from: "e2", to: "e4" }).error, "paused");
  act("resume", ANN);
  assert.equal(act("move", ANN, { from: "e2", to: "e4" }).ok, true);
  assert.equal(act("pause", CAT).error, "not_member");
});

test("presence: quiet players show as away, and only then can the computer take over", () => {
  const { act, state, clock, core, last } = online();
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
  assert.equal(last("chess:seat:replaced", `user_${BOB}`).payload.seat, 1);
  assert.equal(act("move", BOB, { from: "e7", to: "e5" }).error, "not_member");
});

test("the computer can also take over for the host; the guest then owns the game", () => {
  const { act, clock, state } = online();
  clock.t += 20000;
  act("presence", BOB);
  const s = act("replaceBot", BOB).state;
  assert.equal(s.hostId, BOB);
  assert.equal(s.players[0].isBot, true);
  assert.equal(act("move", BOB, { from: "e2", to: "e4" }).ok, true); // the computer's move
  assert.equal(act("move", BOB, { from: "e7", to: "e5" }).ok, true); // Bob's own
  assert.equal(state().ply, 2);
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
  assert.equal(last("chess:game:removed").payload.gameId, other.gameId);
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

test("a saved game comes back exactly, in a new epoch, with everyone away", () => {
  const first = online();
  first.play("e2e4", "e7e5", "g1f3");
  first.act("pause", BOB);
  const before = first.state();
  const record = JSON.parse(JSON.stringify(first.saved.at(-1)));

  const second = setup({ random: () => 0.7 });
  const listed = second.core.savedSummary(record, BOB);
  assert.deepEqual([listed.status, listed.mode, listed.mySeat, listed.ply, listed.paused], ["playing", "online", 1, 3, true]);
  assert.equal(listed.fen, before.fen);

  second.core.restore(record);
  const after = second.ask("join", ANN, { gameId: first.gameId }).state;
  assert.equal(after.fen, before.fen);
  assert.deepEqual(after.moves, before.moves);
  assert.notEqual(after.epoch, before.epoch);
  assert.equal(after.paused, true);
  assert.equal(after.players[0].online, true);
  assert.equal(after.players[1].isOffline, true);
  second.ask("resume", ANN, { gameId: first.gameId });
  assert.equal(second.ask("move", BOB, { gameId: first.gameId, from: "b8", to: "c6" }).ok, true);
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

test("nonsense from a client is answered, never thrown", () => {
  const { core, ask } = setup();
  assert.equal(core.handle("create", "", {}).error, "auth");
  assert.equal(core.handle("toString", ANN, {}).error, "unknown_action");
  assert.equal(core.handle("move", ANN, null).error, "not_found");
  const { gameId } = ask("create", ANN, { color: "w", opponent: { kind: "bot", level: "<b>" } });
  assert.equal(ask("move", ANN, { gameId, from: { a: 1 }, to: null }).error, "illegal_move");
  assert.equal(ask("answer", ANN, { gameId, what: "constructor", yes: true }).error, "bad_request");
  assert.equal(ask("updateSeat", ANN, { gameId, playerIndex: "x" }).error, "bad_request");
  assert.equal(ask("updateSeat", ANN, { gameId, playerIndex: 0, name: "Me" }).error, "bad_request");
});
