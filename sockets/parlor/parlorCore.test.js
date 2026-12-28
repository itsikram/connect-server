// The table host with Chor Police and Call Break. Everything it sends and
// answers is checked, at that moment, for another player's chit or cards.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTableCore } = require("./core");
const { GAMES } = require("./index");

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const copy = (value) => JSON.parse(JSON.stringify(value));

const VIEW_KEYS = {
  police: "babu,chits,history,last,phase,police,round,rounds,seq,totals",
  callbreak: "bids,counts,dealer,hands,history,lastTrick,legal,phase,played,round,rounds,seq,totals,tricks,trick,turn",
};
const STATE_KEYS =
  "createdAt,epoch,game,gameId,hostId,lastAction,match,mode,mySeat,mySeats,options,paused,pausedBy,players," +
  "rematch,result,round,serverTs,status,turnSeat,version,wins";
const keysOf = (value) => Object.keys(value).sort().join();
const sortedList = (text) => text.split(",").sort().join();

/** The seats whose secrets `pid` may see, worked out from the truth. */
const seatsOf = (g, pid) =>
  g.seats
    .map((seat, i) => ((seat.kind === "human" && seat.profileId === pid) || (seat.kind === "local" && g.hostId === pid) ? i : -1))
    .filter((i) => i >= 0);

const checkState = (core, pid, state) => {
  const g = core.games.get(state.gameId);
  const mine = seatsOf(g, pid);
  assert.equal(keysOf(state), sortedList(STATE_KEYS));
  assert.deepEqual(state.mySeats, mine);
  const rest = Object.assign({}, state, { match: null });
  assert.doesNotMatch(JSON.stringify(rest), /"(chor|dakat|hands|chits)"/);
  if (g.status === "lobby") assert.equal(state.match, null);
  const seen = state.match;
  const event = state.lastAction && state.lastAction.event;
  if (!g.match || g.status === "lobby") return;
  if (g.match.hands && event && event.card !== undefined) {
    g.match.hands.forEach((hand, i) => !mine.includes(i) && assert.ok(!hand.includes(event.card)));
  }
  if (!seen) return;
  assert.equal(keysOf(seen), sortedList(VIEW_KEYS[g.match.hands ? "callbreak" : "police"]));
  if (g.match.hands) {
    seen.hands.forEach((hand, i) => {
      if (mine.includes(i)) assert.deepEqual(hand, g.match.hands[i]);
      else assert.equal(hand, null);
    });
    const hidden = g.match.hands.filter((_h, i) => !mine.includes(i)).flat();
    const shown = seen.legal
      .concat(seen.played.map((p) => p.card), seen.trick.cards.map((p) => p.card))
      .concat(seen.lastTrick ? seen.lastTrick.cards.map((p) => p.card) : []);
    shown.forEach((card) => assert.ok(!hidden.includes(card), `card ${card} of another hand`));
    if (!mine.includes(g.match.turn)) assert.deepEqual(seen.legal, []);
  } else if (g.match.phase === "guess") {
    seen.chits.forEach((chit, i) => {
      const open = mine.includes(i) || i === g.match.police || i === g.match.babu;
      assert.equal(chit, open ? g.match.chits[i] : null);
    });
    assert.deepEqual(seen.last, g.match.last);
  }
};

const checked = (key, { seed = 1, core: keep } = {}) => {
  const game = GAMES[key];
  let clock = keep ? keep.clock() : 1000000;
  const t = { game, sent: [], saved: new Map(), errors: [], failures: [] };
  t.clock = () => clock;
  t.core = createTableCore({
    game,
    random: seeded(seed),
    now: () => clock,
    log: (name, data) => name === "action-error" && t.errors.push(data),
    hooks: {
      save: (g) => t.saved.set(g.gameId, JSON.parse(JSON.stringify(t.core.toRecord(g)))),
      removed: (g) => t.saved.delete(g.gameId),
    },
    emit: (target, event, payload) => {
      const sent = copy(payload);
      t.sent.push({ target, event, payload: sent });
      // The core swallows what `emit` throws: it is kept, and fails the test later.
      try {
        if (event === `${key}:state`) {
          assert.ok(target.startsWith("user_"), "a state goes to one person");
          checkState(t.core, target.slice(5), sent);
        } else {
          assert.doesNotMatch(JSON.stringify(sent), /"(match|hands|chits|chor|dakat)"/);
        }
      } catch (error) {
        t.failures.push(error.message);
      }
    },
  });
  t.advance = (ms) => {
    clock += ms;
    t.core.tick();
  };
  t.wait = (ms) => {
    clock += ms;
  };
  t.act = (action, pid, payload) => {
    const answer = t.core.handle(action, pid, payload, { socketId: `s-${pid}` });
    if (answer.state) checkState(t.core, pid, copy(answer.state));
    return answer;
  };
  t.g = (gameId) => t.core.games.get(gameId);
  return t;
};

/** What the person (or the computer, for them) would do now. */
const choose = (t, gameId, seat) => {
  const g = t.g(gameId);
  return t.game.bot(t.game.view(g.match, [seat]), seat, "medium", seeded(g.match.seq + 1));
};

/** Plays on until the game ends: people make their moves, computers by the clock. */
const finishGame = (t, gameId, controller, limit = 2000) => {
  for (let i = 0; i < limit; i += 1) {
    const g = t.g(gameId);
    if (g.status === "ended") return g;
    const present = new Set(g.seats.filter((s) => s.kind === "human").map((s) => s.profileId));
    present.forEach((pid) => t.act("presence", pid, { gameId }));
    const seat = t.game.actor(g.match);
    if (seat === null || g.seats[seat].kind === "bot") {
      t.advance(seat === null ? 13000 : 1000);
    } else {
      const pid = controller || g.seats[seat].profileId || g.hostId;
      const answer = t.act("move", pid, { gameId, seq: g.match.seq, move: choose(t, gameId, seat) });
      assert.equal(answer.ok, true, answer.message);
    }
  }
  return assert.fail("the game did not finish");
};

const people = (t, ids = ["u1", "u2", "u3", "u4"], options = {}) => {
  const made = t.act("create", ids[0], {
    seats: ids.slice(1).map((profileId) => ({ kind: "invite", profileId, name: profileId.toUpperCase() })),
    options,
    host: { name: ids[0].toUpperCase() },
  });
  assert.equal(made.ok, true);
  ids.slice(1).forEach((pid) => assert.equal(t.act("accept", pid, { gameId: made.gameId }).ok, true));
  assert.equal(t.g(made.gameId).status, "playing");
  return made.gameId;
};

const withBots = (t, level = "medium", options = {}) => {
  const made = t.act("create", "u1", {
    seats: [1, 2, 3].map(() => ({ kind: "bot", level })),
    options,
  });
  assert.equal(made.ok, true);
  return made.gameId;
};

const clean = (t) => {
  assert.deepEqual(t.failures, []);
  assert.deepEqual(t.errors, []);
};

for (const key of ["police", "callbreak"]) {
  test(`${key}: lobby, invitations and strangers`, () => {
    const t = checked(key);
    const made = t.act("create", "u1", {
      seats: [{ kind: "invite", profileId: "u2" }, { kind: "open" }, { kind: "open" }],
    });
    const gameId = made.gameId;
    assert.equal(made.state.status, "lobby");
    assert.equal(made.state.match, null);
    const invite = t.sent.find((m) => m.event === `${key}:invite`);
    assert.equal(invite.target, "user_u2");
    assert.equal(invite.payload.type, `${key}_invite`);
    assert.equal(t.act("invites", "u2").invites.length, 1);
    assert.equal(t.act("invites", "s1").invites.length, 0);

    const looked = t.act("join", "s1", { gameId });
    assert.equal(looked.canJoin, true);
    assert.equal(looked.state.match, null);
    assert.equal(t.act("move", "s1", { gameId, move: { type: "next" } }).error, "not_member");
    assert.equal(t.act("start", "s1", { gameId }).error, "host_only");
    assert.equal(t.act("replaceBot", "s1", { gameId }).error, "host_only");
    assert.equal(t.act("invite", "s1", { gameId, to: "s2" }).error, "host_only");

    assert.equal(t.act("accept", "s1", { gameId }).seat, 2);
    assert.equal(t.act("accept", "s2", { gameId }).seat, 3);
    // The last free seat is kept for the person invited.
    assert.equal(t.act("accept", "s3", { gameId }).ok, false);
    assert.equal(t.act("state", "s3", { gameId }).error, "not_member");
    assert.equal(t.act("accept", "u2", { gameId }).seat, 1);
    assert.equal(t.g(gameId).status, "playing");
    assert.equal(t.g(gameId).mode, "online");

    for (const action of ["join", "accept", "state", "move", "leave", "pause", "resume", "rematch", "replaceBot",
      "reinvite", "start", "restart", "invite", "updateSeat", "answer", "aim", "presence", "away"]) {
      const answer = t.act(action, "s3", { gameId, to: "s3", playerIndex: 0, yes: true, what: "rematch" });
      assert.equal(answer.state, undefined, action);
    }
    assert.ok(t.sent.every((m) => m.target !== "user_s3"));
    clean(t);
  });

  test(`${key}: decline, cancel by the host, invite again`, () => {
    const t = checked(key);
    const { gameId } = t.act("create", "u1", { seats: [{ kind: "invite", profileId: "u2" }] });
    assert.equal(t.act("decline", "u2", { gameId }).ok, true);
    assert.equal(t.g(gameId).seats[1].invited, null);
    assert.equal(t.act("state", "u2", { gameId }).ok, true, "open seats stay open to anyone with the link");
    assert.equal(t.act("invite", "u1", { gameId, to: "u3", seat: 2 }).seat, 2);
    assert.equal(t.act("reinvite", "u1", { gameId }).sent, 1);
    assert.equal(t.act("leave", "u1", { gameId }).removed, true);
    assert.equal(t.g(gameId), undefined);
    assert.ok(t.sent.some((m) => m.event === `${key}:game:removed` && m.target === `${key}_${gameId}`));
    assert.equal(t.act("join", "u3", { gameId }).error, "not_found");
    clean(t);
  });

  test(`${key}: start with computers in the free seats, to the end`, () => {
    const t = checked(key);
    const { gameId } = t.act("create", "u1", { seats: [{ kind: "invite", profileId: "u2" }] });
    t.act("accept", "u2", { gameId });
    const started = t.act("start", "u1", { gameId, level: "hard" });
    assert.equal(started.state.status, "playing");
    assert.deepEqual(started.state.players.map((p) => p.kind), ["human", "human", "bot", "bot"]);
    const g = finishGame(t, gameId);
    assert.ok(g.result.winner !== null || g.result.winners.length > 1);
    assert.deepEqual(g.result.scores, t.game.scores(g.match));
    if (g.result.winner !== null) assert.equal(g.wins[g.result.winner], 1);
    clean(t);
  });

  test(`${key}: four people, out of turn, malformed and double sends`, () => {
    const t = checked(key);
    const gameId = people(t);
    const g = t.g(gameId);
    const seat = t.game.actor(g.match);
    const actor = g.seats[seat].profileId;
    const other = g.seats[(seat + 1) % 4].profileId;
    const good = choose(t, gameId, seat);
    assert.equal(t.act("move", other, { gameId, move: good }).error, "not_your_turn");

    const before = JSON.stringify(g.match);
    const junk = [undefined, null, 5, "card", [], {}, { type: "next" }, { type: "guess", seat: "1" },
      { type: "card", card: "1" }, { type: "bid", bid: 99 }, { type: "guess", seat: 9 }, { type: "__proto__" }];
    junk.forEach((move) => {
      const answer = t.act("move", actor, { gameId, move });
      assert.equal(answer.ok, false, JSON.stringify(move));
    });
    [null, "x", 7, [], { gameId: 5 }, { gameId: {} }].forEach((payload) =>
      assert.equal(t.act("move", actor, payload).ok, false),
    );
    ["constructor", "__proto__", "toString", "", "nothing"].forEach((action) =>
      assert.equal(t.act(action, actor, { gameId }).error, "unknown_action"),
    );
    assert.equal(t.act("move", actor, { gameId, seq: "zz", move: good }).error, "stale");
    assert.equal(JSON.stringify(t.g(gameId).match), before);

    const seq = g.match.seq;
    assert.equal(t.act("move", actor, { gameId, seq, move: good }).ok, true);
    const again = t.act("move", actor, { gameId, seq, move: good });
    assert.equal(again.error, "stale");
    assert.equal(again.state.match.seq, seq + 1);
    assert.equal(t.g(gameId).match.seq, seq + 1);
    finishGame(t, gameId);
    clean(t);
  });

  test(`${key}: pause stops the computers and the moves`, () => {
    const t = checked(key);
    const gameId = withBots(t);
    const g = t.g(gameId);
    assert.equal(g.mode, "computer");
    // To the first moment a computer has to move.
    while (g.match && t.game.actor(t.g(gameId).match) === 0) {
      t.act("move", "u1", { gameId, move: choose(t, gameId, 0) });
    }
    assert.equal(t.act("pause", "u1", { gameId }).state.paused, true);
    const seq = t.g(gameId).match.seq;
    for (let i = 0; i < 5; i += 1) t.advance(3000);
    assert.equal(t.g(gameId).match.seq, seq);
    assert.equal(t.act("move", "u1", { gameId, move: { type: "next" } }).error, "paused");
    assert.equal(t.act("resume", "u1", { gameId }).state.paused, false);
    t.act("presence", "u1", { gameId });
    t.advance(100);
    assert.equal(t.g(gameId).match.seq, seq, "no move right after resuming");
    finishGame(t, gameId);
    assert.equal(t.act("restart", "u1", { gameId }).state.status, "playing");
    clean(t);
  });

  test(`${key}: computers wait while nobody watches`, () => {
    const t = checked(key);
    const gameId = withBots(t);
    while (t.game.actor(t.g(gameId).match) === 0) t.act("move", "u1", { gameId, move: choose(t, gameId, 0) });
    const seq = t.g(gameId).match.seq;
    t.wait(20000);
    t.core.sweep();
    t.advance(5000);
    assert.equal(t.g(gameId).match.seq, seq);
    t.act("presence", "u1", { gameId });
    t.advance(1000);
    assert.equal(t.g(gameId).match.seq, seq + 1);
    clean(t);
  });

  test(`${key}: presence, a player away is replaced by the computer`, () => {
    const t = checked(key);
    const gameId = people(t);
    assert.equal(t.act("replaceBot", "u1", { gameId, playerIndex: 2 }).error, "still_here");
    t.wait(16000);
    ["u1", "u2", "u4"].forEach((pid) => t.act("presence", pid, { gameId }));
    t.core.sweep();
    const state = t.act("state", "u1", { gameId }).state;
    assert.deepEqual(state.players.map((p) => p.isOffline), [false, false, true, false]);
    assert.equal(t.act("reinvite", "u1", { gameId }).sent, 1);
    assert.equal(t.act("replaceBot", "u1", { gameId, playerIndex: 0 }).error, "bad_request");
    assert.equal(t.act("replaceBot", "u1", { gameId, playerIndex: null, level: "easy" }).ok, true);
    assert.equal(t.g(gameId).seats[2].kind, "bot");
    assert.equal(t.g(gameId).seats[2].level, "easy");
    assert.ok(t.sent.some((m) => m.event === `${key}:seat:replaced` && m.target === "user_u3"));
    assert.equal(t.act("state", "u3", { gameId }).error, "not_member");
    const count = t.sent.filter((m) => m.target === "user_u3").length;
    finishGame(t, gameId);
    assert.equal(t.sent.filter((m) => m.target === "user_u3").length, count);
    clean(t);
  });

  test(`${key}: leaving hands the seat to the computer`, () => {
    const t = checked(key);
    const gameId = people(t);
    assert.equal(t.act("leave", "u1", { gameId }).ok, true);
    const g = t.g(gameId);
    assert.equal(g.seats[0].kind, "bot");
    assert.equal(g.hostId, "u2");
    assert.equal(g.status, "playing");
    t.act("leave", "u3", { gameId });
    t.act("leave", "u4", { gameId });
    assert.equal(g.mode, "computer");
    finishGame(t, gameId);
    assert.equal(t.act("leave", "u2", { gameId }).removed, true);
    clean(t);
  });

  test(`${key}: a rematch needs every person`, () => {
    const t = checked(key);
    const gameId = people(t);
    assert.equal(t.act("rematch", "u1", { gameId }).error, "not_ended");
    finishGame(t, gameId);
    const epoch = t.g(gameId).epoch;
    assert.deepEqual(t.act("rematch", "u1", { gameId }).state.rematch, { seats: [0] });
    assert.equal(t.act("rematch", "u1", { gameId }).state.status, "ended");
    t.act("answer", "u2", { gameId, what: "rematch", yes: false });
    assert.equal(t.g(gameId).offers.rematch, null);
    t.wait(16000);
    ["u1", "u2", "u3"].forEach((pid) => t.act("presence", pid, { gameId }));
    t.core.sweep();
    t.act("rematch", "u1", { gameId });
    assert.equal(t.act("invites", "u4").invites.length, 1, "somebody away is invited back");
    t.act("rematch", "u2", { gameId });
    t.act("rematch", "u3", { gameId });
    assert.equal(t.g(gameId).status, "ended");
    t.act("answer", "u4", { gameId, what: "rematch", yes: true });
    const g = t.g(gameId);
    assert.equal(g.status, "playing");
    assert.equal(g.round, 2);
    assert.equal(g.epoch, epoch);
    assert.equal(g.result, null);
    assert.equal(t.act("invites", "u4").invites.length, 0);
    if (key === "callbreak") assert.equal(g.match.dealer, 0);
    finishGame(t, gameId);
    clean(t);
  });

  test(`${key}: players on one device, played by the host`, () => {
    const t = checked(key);
    const made = t.act("create", "u1", {
      seats: [{ kind: "local", name: "Mina" }, { kind: "local", name: "Raju" }, { kind: "bot", level: "easy" }],
    });
    assert.equal(made.state.mode, "local");
    assert.deepEqual(made.state.mySeats, [0, 1, 2]);
    assert.equal(t.act("accept", "s1", { gameId: made.gameId }).ok, false);
    assert.equal(t.act("join", "s1", { gameId: made.gameId }).error, "not_member");
    finishGame(t, made.gameId, "u1");
    clean(t);
    assert.equal(
      t.act("create", "u1", { seats: [{ kind: "local" }, { kind: "open" }] }).error,
      "bad_request",
    );
  });

  test(`${key}: saved and brought back in the middle of a game`, () => {
    const t = checked(key, { seed: 3 });
    const gameId = people(t);
    for (let i = 0; i < 6; i += 1) {
      const g = t.g(gameId);
      const seat = t.game.actor(g.match);
      if (seat === null) t.act("move", "u1", { gameId, move: { type: "next" } });
      else t.act("move", g.seats[seat].profileId, { gameId, move: choose(t, gameId, seat) });
    }
    t.act("pause", "u2", { gameId });
    const record = t.saved.get(gameId);
    assert.deepEqual(record.playerProfileIds, ["u1", "u2", "u3", "u4"]);
    assert.equal(record.ended, false);

    const summary = t.core.savedSummary(record, "u3");
    assert.equal(summary.mySeat, 2);
    assert.equal(summary.mode, "online");
    assert.equal(summary.paused, true);
    assert.doesNotMatch(JSON.stringify(summary), /"(match|hands|chits|chor|dakat)"/);

    const back = checked(key, { seed: 4, core: t });
    back.core.restore(copy(record));
    assert.deepEqual(back.g(gameId).match, t.g(gameId).match);
    assert.equal(back.g(gameId).paused.name, "U2");
    for (const pid of ["u1", "u2", "u3", "u4"]) {
      const before = t.act("state", pid, { gameId }).state;
      const after = back.act("state", pid, { gameId }).state;
      assert.deepEqual(after.match, before.match);
      assert.ok(after.version > record.data.version);
      assert.notEqual(after.epoch, before.epoch);
    }
    back.act("resume", "u1", { gameId });
    finishGame(back, gameId);
    assert.equal(back.saved.get(gameId).ended, true);
    const again = checked(key, { core: back });
    again.core.restore(copy(back.saved.get(gameId)));
    assert.deepEqual(again.g(gameId).result, back.g(gameId).result);
    assert.equal(again.g(gameId).status, "ended");
    clean(back);

    // A match that makes no sense is dealt again.
    const spoiled = copy(record);
    if (spoiled.data.match.hands) spoiled.data.match.hands[0] = [1, 1, 1];
    else spoiled.data.match.chits = ["chor", "chor", "chor", "chor"];
    const fresh = checked(key, { core: t });
    fresh.core.restore(spoiled);
    assert.equal(fresh.g(gameId).status, "playing");
    assert.equal(fresh.g(gameId).match.seq, 0);
    assert.notEqual(t.game.load(fresh.g(gameId).match), null);
  });

  test(`${key}: an invitation survives a restart`, () => {
    const t = checked(key);
    const { gameId } = t.act("create", "u1", { seats: [{ kind: "invite", profileId: "u2" }] });
    const back = checked(key, { core: t });
    back.core.restore(copy(t.saved.get(gameId)));
    assert.equal(back.act("invites", "u2").invites.length, 1);
    assert.equal(back.act("accept", "u2", { gameId }).seat, 1);
    clean(back);
  });

  test(`${key}: many whole games at the table, nothing foreign ever sent`, () => {
    const t = checked(key, { seed: 9 });
    const matches = key === "police" ? 200 : 30;
    for (let i = 0; i < matches; i += 1) {
      const gameId = i % 2 ? people(t) : withBots(t, i % 4 ? "easy" : "medium");
      finishGame(t, gameId);
      t.act("leave", "u1", { gameId });
      ["u2", "u3", "u4"].forEach((pid) => t.act("leave", pid, { gameId }));
      t.sent.length = 0;
    }
    clean(t);
  });
}

test("the two player moves are refused at these tables", () => {
  const t = checked("police");
  const gameId = withBots(t);
  assert.equal(t.act("resign", "u1", { gameId }).error, "unsupported");
  assert.equal(t.act("aim", "u1", { gameId }).error, "unknown_action");
});

test("the games by key; pool is only read when asked for", () => {
  assert.deepEqual(Object.keys(GAMES), ["police", "callbreak", "pool"]);
  assert.equal(GAMES.police.key, "police");
  assert.equal(GAMES.callbreak.key, "callbreak");
});
