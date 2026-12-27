// What one connection may send: nothing it says may stop the server, and it
// can't ring at somebody all the time. Chess and Ludo have the same first part.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const ludoStore = require("../ludo/store");
const { openInvites } = require("../ludo/guard");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
const EVE = "e".repeat(24);
ludoStore.loadProfiles = async () => new Map();
ludoStore.isProfileId = (id) => /^[0-9a-f]{24}$/.test(id);
const blocks = new Set(); // "a:b"
let checked = async (a, b) => blocks.has(`${a}:${b}`) || blocks.has(`${b}:${a}`);
ludoStore.isBlockedBetween = (a, b) => checked(a, b);
ludoStore.blockedAround = async (me) => [...blocks].map((pair) => pair.split(":")).filter((pair) => pair.includes(me)).map(([a, b]) => (a === me ? b : a));

/** One player's connection, without a network. */
const connect = (game, me = ANN) => {
  const attach = require(`../${game}Socket`);
  const sent = [];
  const io = { to: (target) => ({ emit: (event, payload) => sent.push({ target, event, payload }), volatile: { emit: () => {} } }) };
  io.volatile = io;
  const rooms = new Set();
  const socket = Object.assign(new EventEmitter(), { id: `socket-${game}`, join: (room) => rooms.add(room), leave: (room) => rooms.delete(room), data: { profileId: me } });
  const heard = [];
  const listen = socket.emit.bind(socket);
  socket.emit = (event, payload) => heard.push([event, payload]); // to the player
  attach(io, socket, me);
  return {
    sent,
    rooms,
    host: attach.hostFor(io),
    heard,
    /** Like a message from the player: every handler runs now, and nobody catches what it throws. */
    say: (event, ...args) => listen(event, ...args),
    ask: (event, payload) => new Promise((done) => listen(event, payload, done)),
  };
};

const ODD_IDS = [{ toString: 1 }, { toString: null, valueOf: null }, [], {}, true, null];

["carrom", "chess", "ludo"].forEach((game) => {
  test(`${game}: an id that is no id is refused, and nothing is thrown`, async () => {
    const { say } = connect(game);
    const left = [];
    const caught = (error) => left.push(error);
    process.on("unhandledRejection", caught);
    ["ping", "join", "leave", "board:closed", "create", "invite", "aim", "shoot", "move", "roll"].forEach((name) => {
      ODD_IDS.forEach((gameId) => assert.doesNotThrow(() => say(`${game}:${name}`, { gameId }, () => {}), `${name} ${JSON.stringify(gameId)}`));
      [undefined, null, 7, "text"].forEach((payload) => {
        if (game === "carrom") assert.doesNotThrow(() => say(`${game}:${name}`, payload, () => {}), `${name} ${payload}`);
      });
    });
    await new Promise((done) => setTimeout(done, 50));
    process.off("unhandledRejection", caught);
    if (game === "carrom") assert.deepEqual(left, []);
  });
});

test("odd contents of a message are answered too", async () => {
  const { ask } = connect("carrom");
  const made = await ask("carrom:create", { color: "w", opponent: { kind: "local", name: "Dad" } });
  assert.equal(made.ok, true, made.error);
  const { gameId } = made;
  const bad = { toString: 1 };
  for (const [event, payload] of [
    ["carrom:shoot", { shots: bad, x: bad, dx: bad, dy: bad, power: bad }],
    ["carrom:answer", { what: bad }],
    ["carrom:invite", { to: bad }],
    ["carrom:seat:update", { playerIndex: bad, name: bad }],
    ["carrom:create", { opponent: { kind: bad, profileId: bad, name: bad }, variant: bad, color: bad }],
  ]) {
    const answer = await ask(event, { ...payload, gameId });
    assert.equal(typeof answer.ok, "boolean", event);
  }
  assert.equal((await ask("carrom:state:get", { gameId })).state.shots, 0);
});

/** A new game with one invitation, as each game writes it. */
const inviting = (game, profileId) =>
  game === "ludo" ? { playerCount: 2, seats: [{ kind: "invite", profileId }] } : { opponent: { kind: "invite", profileId } };
const solo = (game) => (game === "ludo" ? { playerCount: 2, seats: [{ kind: "bot" }] } : { opponent: { kind: "bot" } });

["carrom", "chess", "ludo"].forEach((game, index) => {
  // Everybody has their own allowance, so each test has its own player.
  const person = (n) => `${index}${n}`.repeat(12);
  const friend = person(9);

  test(`${game}: a repeated invitation is answered, but rings twice at most`, async () => {
    const { ask, sent } = connect(game, person(1));
    const rings = () => sent.filter(({ event }) => event === `${game}:invite`).length;
    const made = await ask(`${game}:create`, inviting(game, friend));
    assert.equal(made.ok, true, made.error);
    for (let n = 0; n < 12; n += 1) assert.equal((await ask(`${game}:reinvite`, { gameId: made.gameId })).ok, true);
    assert.equal(rings(), 2);
    // New games don't help either: the same person hears four a minute.
    for (let n = 0; n < 6; n += 1) assert.equal((await ask(`${game}:create`, inviting(game, friend))).ok, true);
    assert.equal(rings(), 4);
    assert.equal((await ask(`${game}:create`, solo(game))).ok, true);
  });

  test(`${game}: nothing goes across a block, in either direction, and nothing when it can't be checked`, async () => {
    const me = person(2);
    const { ask, sent, host } = connect(game, me);
    const made = await ask(`${game}:create`, game === "ludo" ? { playerCount: 2, seats: [{ kind: "open" }] } : { opponent: { kind: "open" } });
    const { gameId } = made;
    for (const pair of [`${me}:${EVE}`, `${EVE}:${me}`]) {
      blocks.add(pair);
      assert.equal((await ask(`${game}:create`, inviting(game, EVE))).error, "not_allowed");
      assert.equal((await ask(`${game}:invite`, { gameId, to: EVE })).error, "not_allowed");
      assert.equal((await host.handle("accept", EVE, { gameId })).error, "not_allowed");
      blocks.clear();
    }
    const normal = checked;
    checked = async () => { throw new Error("the database is away"); };
    assert.equal((await ask(`${game}:invite`, { gameId, to: EVE })).error, "server_error");
    checked = normal;
    assert.deepEqual(sent.filter(({ event }) => event === `${game}:invite`), []);

    // An invitation that was sent before the block leaves the list with it.
    assert.equal((await ask(`${game}:invite`, { gameId, to: EVE })).ok, true);
    const invited = await host.handle("invites", EVE);
    assert.equal(invited.invites.length, 1);
    blocks.add(`${EVE}:${me}`);
    assert.deepEqual(await openInvites(ludoStore, EVE, invited.invites), []);
    assert.equal((await ask(`${game}:reinvite`, { gameId })).sent || 0, 0);
    blocks.clear();
    assert.equal((await host.handle("accept", EVE, { gameId })).ok, true);
  });

  test(`${game}: made-up games are not kept, and one connection watches 20 at most`, async () => {
    const me = person(3);
    const { ask, say, rooms, host } = connect(game, me);
    const quiet = () => new Promise((done) => setTimeout(done, 20));
    say(`${game}:ping`, { gameId: "x".repeat(65) });
    say(`${game}:ping`, { gameId: "a b" });
    say(`${game}:ping`, { gameId: "nosuchgame" });
    await quiet();
    assert.deepEqual([...rooms], [`user_${me}`]);
    const ids = [];
    for (let n = 0; n < 22; n += 1) ids.push((await host.handle("create", person(4), solo(game))).gameId);
    // The heartbeat alone brings a player's connection into the room.
    ids.forEach((gameId) => say(`${game}:ping`, { gameId }));
    await quiet();
    assert.deepEqual([...rooms].slice(1), ids.slice(2).map((gameId) => `${game}_${gameId}`));
    // Enough asked for the next seconds; a board that is open goes on.
    let answer;
    for (let n = 0; n < 12; n += 1) answer = await ask(`${game}:games:get`, {});
    assert.deepEqual([answer.ok, answer.error, answer.games], [false, "too_fast", []]);
  });
});
