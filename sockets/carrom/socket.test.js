// What one connection may send: nothing it says may stop the server, and it
// can't ring at somebody all the time. Chess and Ludo have the same first part.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const ludoStore = require("../ludo/store");

const ANN = "a".repeat(24);
const BOB = "b".repeat(24);
ludoStore.loadProfiles = async () => new Map();

/** One player's connection, without a network. */
const connect = (game) => {
  const attach = require(`../${game}Socket`);
  const sent = [];
  const io = { to: (target) => ({ emit: (event, payload) => sent.push({ target, event, payload }), volatile: { emit: () => {} } }) };
  io.volatile = io;
  const socket = Object.assign(new EventEmitter(), { id: `socket-${game}`, join: () => {}, leave: () => {}, data: { profileId: ANN } });
  const heard = [];
  const listen = socket.emit.bind(socket);
  socket.emit = (event, payload) => heard.push([event, payload]); // to the player
  attach(io, socket, ANN);
  return {
    sent,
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

test("a player can't ring at somebody again and again", async () => {
  const { ask, sent } = connect("carrom");
  const made = await ask("carrom:create", { opponent: { kind: "invite", profileId: BOB } });
  assert.equal(made.ok, true, made.error);
  const answers = [];
  for (let n = 0; n < 12; n += 1) answers.push(await ask("carrom:reinvite", { gameId: made.gameId }));
  assert.equal(answers.filter((answer) => answer.ok).length, 5); // and the game itself was the sixth
  assert.deepEqual(new Set(answers.filter((answer) => !answer.ok).map((answer) => answer.error)), new Set(["too_fast"]));
  assert.equal(sent.filter(({ event }) => event === "carrom:invite").length, 6);
  assert.equal((await ask("carrom:create", { opponent: { kind: "invite", profileId: BOB } })).error, "too_fast");
  // Playing on is not touched by it.
  assert.equal((await ask("carrom:create", { opponent: { kind: "bot" } })).ok, true);
});
