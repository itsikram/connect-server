// What one connection may send: nothing it says may stop the server, and a
// stranger gets nothing back.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createParlorSocket } = require("./socket");
const { standIn, aimingGame } = require("./fixtures/standIn");
const { makeStore } = require("./fixtures/memoryStore");

const [ANN, BOB, EVE] = ["a", "b", "e"].map((letter) => letter.repeat(24));
const quiet = (ms = 20) => new Promise((done) => setTimeout(done, ms));
const hosts = [];
test.after(() => Promise.all(hosts.map((host) => host.stop())));

/** One server with one game, and players' connections without a network. */
const server = (game = standIn("police", 4)) => {
  const store = makeStore();
  const parlor = createParlorSocket(game, { store });
  const sent = [];
  const io = { to: (target) => ({ emit: (event, payload) => sent.push({ target, event, payload }), volatile: { emit: () => {} } }) };
  const host = parlor.hostFor(io);
  hosts.push(host);
  let sockets = 0;
  const connect = (me) => {
    const rooms = new Set();
    const id = `socket-${(sockets += 1)}`;
    const socket = Object.assign(new EventEmitter(), { id, join: (room) => rooms.add(room), leave: (room) => rooms.delete(room), data: { profileId: me } });
    const heard = [];
    const listen = socket.emit.bind(socket);
    socket.emit = (event, payload) => heard.push([event, payload]); // to the player
    parlor.connect(io, socket, me);
    return {
      rooms,
      heard,
      /** Like a message from the player: every handler runs now, and nobody catches what it throws. */
      say: (event, ...args) => listen(`${game.key}:${event}`, ...args),
      ask: (event, payload) => new Promise((done) => listen(`${game.key}:${event}`, payload, done)),
      drop: () => listen("disconnect"),
    };
  };
  return { store, sent, host, connect };
};

const ODD = [{ toString: 1 }, { toString: null, valueOf: null }, [], {}, true, null, 7, "text"];
const EVENTS = ["create", "join", "accept", "invite", "reinvite", "start", "move", "aim", "resign", "answer", "rematch",
  "restart", "pause", "resume", "replace:bot", "seat:update", "leave", "board:closed", "state:get", "ping", "games:get", "invites:get", "invites:dismiss"];

test("odd messages are answered, and nothing is thrown", async () => {
  const { connect } = server(aimingGame());
  const { say, ask } = connect(ANN);
  const left = [];
  const caught = (error) => left.push(error);
  process.on("unhandledRejection", caught);
  EVENTS.forEach((event) => {
    ODD.forEach((odd) => {
      assert.doesNotThrow(() => say(event, odd, () => {}), `${event} ${JSON.stringify(odd)}`);
      assert.doesNotThrow(() => say(event, { gameId: odd }, () => {}), `${event} gameId ${JSON.stringify(odd)}`);
    });
    assert.doesNotThrow(() => say(event), event);
  });
  await quiet(50);
  process.off("unhandledRejection", caught);
  assert.deepEqual(left, []);
  assert.equal(typeof (await ask("games:get", {})).ok, "boolean");
});

test("odd contents of a message are answered too", async () => {
  const { connect } = server();
  const { ask } = connect(ANN);
  const made = await ask("create", { seats: [{ kind: "local", name: "Dad" }, { kind: "bot" }, { kind: "bot" }] });
  assert.equal(made.ok, true, made.error);
  const { gameId } = made;
  const bad = { toString: 1 };
  for (const [event, payload] of [
    ["move", { seq: bad, move: bad }],
    ["move", { move: { type: bad, seat: bad } }],
    ["answer", { what: bad }],
    ["invite", { to: bad, seat: bad }],
    ["seat:update", { playerIndex: bad, name: bad }],
    ["replace:bot", { playerIndex: bad, level: bad }],
    ["create", { seats: [{ kind: bad, profileId: bad, name: bad }], options: bad, host: bad }],
    ["create", { seats: "three", options: null }],
  ]) {
    const answer = await ask(event, { gameId, ...payload });
    assert.equal(typeof answer.ok, "boolean", event);
  }
  assert.deepEqual((await ask("state:get", { gameId })).state.match.played, []);
});

test("out of turn, stale and impossible moves change nothing", async () => {
  const { connect } = server();
  const ann = connect(ANN);
  const bob = connect(BOB);
  const eve = connect(EVE);
  const { gameId } = await ann.ask("create", { seats: [{ kind: "invite", profileId: BOB }, { kind: "bot" }, { kind: "bot" }] });
  await bob.ask("accept", { gameId });
  assert.equal((await bob.ask("move", { gameId, move: { type: "play" } })).error, "not_your_turn");
  assert.equal(bob.heard.at(-1)[0], "police:error");
  assert.equal((await eve.ask("move", { gameId, move: { type: "play" } })).error, "not_member");
  assert.equal((await ann.ask("move", { gameId, move: { type: "cheat" } })).error, "illegal");
  const { state } = await ann.ask("state:get", { gameId });
  assert.equal((await ann.ask("move", { gameId, seq: state.match.seq, move: { type: "play" } })).ok, true);
  const again = await ann.ask("move", { gameId, seq: state.match.seq, move: { type: "play" } });
  assert.equal(again.error, "stale");
  assert.deepEqual(again.state.match.played, [0]);
});

test("a stranger gets no state and no place in the room of a running game", async () => {
  const { connect, host } = server();
  const ann = connect(ANN);
  const eve = connect(EVE);
  const { gameId } = await ann.ask("create", { seats: [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }] });
  const secrets = host.games.get(gameId).match.secrets;
  for (const event of ["join", "accept", "state:get"]) assert.equal((await eve.ask(event, { gameId })).ok, false, event);
  eve.say("ping", { gameId });
  await quiet();
  assert.deepEqual([...eve.rooms], [`user_${EVE}`]);
  assert.ok(!secrets.some((word) => JSON.stringify(eve.heard).includes(word)));
});

test("one of two tabs closing keeps the player there; the last one marks them away", async () => {
  const { connect, host } = server();
  const one = connect(ANN);
  const two = connect(ANN);
  const { gameId } = await one.ask("create", { seats: [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }] });
  await two.ask("join", { gameId });
  const online = async () => (await host.handle("state", ANN, { gameId })).state.players[0].online;
  one.drop();
  await quiet();
  assert.equal(await online(), true);
  two.drop();
  await quiet();
  assert.equal(await online(), false);
  const three = connect(ANN);
  await three.ask("join", { gameId });
  assert.equal(await online(), true);
});

test("too many moves or aims are dropped", async () => {
  const { connect } = server(aimingGame());
  const ann = connect(ANN);
  const bob = connect(BOB);
  const { gameId } = await ann.ask("create", { seats: [{ kind: "invite", profileId: BOB }] });
  await bob.ask("accept", { gameId });
  const moves = await Promise.all(Array.from({ length: 30 }, () => bob.ask("move", { gameId, move: { type: "play" } })));
  assert.ok(moves.filter((answer) => answer.error === "too_fast").length >= 15);
  const aims = await Promise.all(Array.from({ length: 30 }, () => ann.ask("aim", { gameId, aim: { dx: 1 } })));
  assert.ok(aims.filter((answer) => answer.ok).length <= 7);
  assert.equal((await ann.ask("aim", { gameId, aim: { dx: 1, text: "x".repeat(500) } })).ok, false);
});

test("an invitation shows in the list and leaves it with a block or a no", async () => {
  const { connect, store } = server();
  const ann = connect(ANN);
  const bob = connect(BOB);
  const { gameId } = await ann.ask("create", { seats: [{ kind: "invite", profileId: BOB }] });
  assert.deepEqual((await bob.ask("invites:get", {})).invites.map((one) => one.gameId), [gameId]);
  store.blocks.add(`${BOB}:${ANN}`);
  assert.deepEqual((await bob.ask("invites:get", {})).invites, []);
  store.blocks.clear();
  assert.equal((await bob.ask("invites:dismiss", { gameId })).ok, true);
  assert.deepEqual((await bob.ask("invites:get", {})).invites, []);
  assert.deepEqual(store.cleared, [[BOB, gameId]]);
});

test("lists come without the photos picked on a phone", async () => {
  const { connect } = server();
  const ann = connect(ANN);
  const photo = "data:image/png;base64,AAAA";
  const made = await ann.ask("create", { seats: [{ kind: "local", name: "Dad", avatar: photo }, { kind: "bot" }, { kind: "bot" }] });
  assert.equal(made.ok, true, made.error);
  const { games } = await ann.ask("games:get", {});
  assert.equal(games[0].players[1].avatar, null);
});
