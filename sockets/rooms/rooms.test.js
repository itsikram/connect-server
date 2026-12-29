// Rooms of all six games over the real sockets: an ID to join by, and a
// password that nobody gets around. Run: npm run test:rooms
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const store = require("../ludo/store");
const { makeDatabase } = require("./fixtures/memoryDatabase");
const { createRegistry } = require("./registry");
const registryModule = require("./registry");

// No database here. Who blocked whom, before the games are loaded.
const blocks = new Set();
Object.assign(store, {
  isBlockedBetween: async (a, b) => blocks.has(`${a}:${b}`) || blocks.has(`${b}:${a}`),
  blockedAround: async (me) => [...blocks].map((pair) => pair.split(":")).filter((pair) => pair.includes(me)).map(([a, b]) => (a === me ? b : a)),
});
const database = makeDatabase();
const registry = createRegistry({ database });
registryModule.sharedRegistry = () => registry;

const SOCKETS = {
  ludo: require("../ludoSocket"),
  chess: require("../chessSocket"),
  carrom: require("../carromSocket"),
  police: require("../policeSocket"),
  callbreak: require("../callbreakSocket"),
  pool: require("../poolSocket"),
};
const roomSocket = require("../roomSocket");
const GAMES = Object.keys(SOCKETS);
const SEATS = { ludo: 4, police: 4, callbreak: 4, chess: 2, carrom: 2, pool: 2 };

let people = 0;
/** A new person for each test: limits count per person. */
const person = () => (people += 1).toString(16).padStart(24, "0");

const sockets = new Map();
const members = new Map(); // room -> Set of socket ids
const io = {
  to: () => ({ emit: () => {}, volatile: { emit: () => {} } }),
  sockets: { adapter: { rooms: members }, sockets },
};
const connect = (me) => {
  const id = `socket-${sockets.size + 1}`;
  const socket = Object.assign(new EventEmitter(), {
    id,
    data: { profileId: me },
    join: (room) => members.set(room, (members.get(room) || new Set()).add(id)),
    leave: (room) => members.get(room)?.delete(id),
  });
  sockets.set(id, socket);
  const listen = socket.emit.bind(socket);
  socket.emit = () => {};
  for (const open of Object.values(SOCKETS)) open(io, socket, me);
  roomSocket(io, socket, me, { registry });
  return {
    me,
    ask: (event, payload) => new Promise((done) => listen(event, payload, done)),
    watches: (gameId) => [...members].some(([room, ids]) => room.includes(gameId) && ids.has(id)),
  };
};
test.after(async () => {
  for (const socket of Object.values(SOCKETS)) {
    const host = socket.hostFor(io);
    await (host.stop || host.shutdown)?.();
  }
  setTimeout(() => process.exit(), 50).unref();
});

/** A game whose other seats wait: for the invited people, then for anybody. */
const create = async (host, game, invited = []) => {
  const others = SEATS[game] - 1;
  const seats = Array.from({ length: others }, (_, i) => (invited[i] ? { kind: "invite", profileId: invited[i] } : { kind: "open" }));
  const payload = others > 1 ? { playerCount: SEATS[game], seats } : { opponent: seats[0], seats };
  const made = await host.ask(`${game}:create`, payload);
  assert.equal(made.ok, true, `${game}: ${made.message}`);
  const gameId = made.gameId || made.state.gameId;
  const { room } = await host.ask("room:get", { game, gameId });
  return { gameId, room };
};
const playersOf = (game, gameId) =>
  SOCKETS[game].hostFor(io).games.get(gameId).seats.filter((seat) => seat.kind === "human").map((seat) => seat.profileId);

for (const game of GAMES) {
  test(`${game}: strangers join with the ID until the seats are taken`, async () => {
    const host = connect(person());
    const { gameId, room } = await create(host, game);
    assert.match(room.code, /^\d{8}$/);
    assert.deepEqual({ ...room, code: 0 }, { game, gameId, code: 0, locked: false, isHost: true });
    assert.equal((await host.ask("room:get", { game, gameId })).room.code, room.code, "the ID stays");

    const guests = Array.from({ length: SEATS[game] - 1 }, () => connect(person()));
    for (const [index, guest] of guests.entries()) {
      const code = index ? room.code : `${room.code.slice(0, 4)} ${room.code.slice(4)}`;
      const entered = await guest.ask("room:enter", { code });
      assert.deepEqual({ ...entered, seat: 0 }, { ok: true, game, gameId, seat: 0 });
      assert.equal((await guest.ask("room:enter", { code })).ok, true, "tapped twice");
    }
    assert.deepEqual(playersOf(game, gameId).sort(), [host, ...guests].map((one) => one.me).sort());
    assert.equal(SOCKETS[game].hostFor(io).games.get(gameId).status, "playing", "full: the game starts");
    assert.equal((await host.ask("room:get", { game, gameId })).room, null);
    const late = await connect(person()).ask("room:enter", { code: room.code });
    assert.equal(late.ok, false);
    assert.equal(late.error, "started");
  });

  test(`${game}: with a password, neither the ID nor the link is enough`, async () => {
    const friend = connect(person());
    const [host, stranger, watcher] = [connect(person()), connect(person()), connect(person())];
    const { gameId, room } = await create(host, game, [friend.me]);
    await watcher.ask(`${game}:state:get`, { gameId });

    assert.equal((await stranger.ask("room:password", { game, gameId, password: "mine" })).error, "host_only");
    assert.equal((await stranger.ask("room:get", { game, gameId })).error, "not_member");
    assert.equal((await host.ask("room:password", { game, gameId, password: "abc" })).error, "bad_password");
    const locked = await host.ask("room:password", { game, gameId, password: "s3cret!" });
    assert.equal(locked.room.locked, true);
    assert.equal(watcher.watches(gameId), false, "whoever only watched is out");
    assert.equal(host.watches(gameId), true);

    for (const event of ["join", "accept", "state:get"]) {
      const answer = await stranger.ask(`${game}:${event}`, { gameId });
      assert.equal(answer.ok, false, event);
      assert.equal(answer.error, "password", event);
      assert.equal(answer.state, undefined, event);
      assert.equal(stranger.watches(gameId), false, event);
    }
    assert.equal((await stranger.ask("room:enter", { code: room.code })).error, "password");
    assert.equal((await stranger.ask("room:enter", { code: room.code, password: "nope" })).error, "wrong_password");
    assert.equal((await stranger.ask("room:enter", { game, gameId, password: "S3cret!" })).error, "wrong_password");
    const answers = JSON.stringify([locked, await host.ask(`${game}:state:get`, { gameId }), await host.ask("room:get", { game, gameId })]);
    assert.ok(!answers.includes("s3cret!") && !/secret/.test(answers), "the password is never sent");

    // The invited friend needs no password.
    assert.equal((await friend.ask(`${game}:accept`, { gameId })).ok, true);
    if (SEATS[game] > 2) {
      assert.equal((await stranger.ask("room:enter", { game, gameId, password: " s3cret! " })).ok, true);
      assert.ok(playersOf(game, gameId).includes(stranger.me));
      assert.equal((await stranger.ask(`${game}:state:get`, { gameId })).ok, true, "a player from now on");
      await host.ask("room:password", { game, gameId, password: "" });
      assert.equal((await connect(person()).ask("room:enter", { code: room.code })).ok, true, "open again");
    }
  });

  test(`${game}: the ID also gives a seat kept for somebody who did not come`, async () => {
    const [host, guest] = [connect(person()), connect(person())];
    const invited = Array.from({ length: SEATS[game] - 1 }, person);
    const { gameId, room } = await create(host, game, invited);
    assert.equal((await guest.ask("room:enter", { code: room.code })).ok, true);
    assert.ok(playersOf(game, gameId).includes(guest.me));
  });
}

test("blocked people don't meet, and lose nobody their seat", async () => {
  for (const game of GAMES) {
    const [host, guest] = [connect(person()), connect(person())];
    const invited = Array.from({ length: SEATS[game] - 1 }, person);
    const { gameId, room } = await create(host, game, invited);
    blocks.add(`${host.me}:${guest.me}`);
    assert.equal((await guest.ask("room:enter", { code: room.code })).ok, false, game);
    const kept = SOCKETS[game].hostFor(io).games.get(gameId).seats.filter((seat) => seat.invited).length;
    assert.equal(kept, invited.length, game);
  }
});

test("passwords and IDs can't be guessed", async () => {
  const host = connect(person());
  const { gameId, room } = await create(host, "ludo");
  await host.ask("room:password", { game: "ludo", gameId, password: "1234" });
  const thief = connect(person());
  const tries = await Promise.all(Array.from({ length: 12 }, (_, i) => thief.ask("room:enter", { code: room.code, password: `000${i}` })));
  assert.deepEqual(tries.map((one) => one.error), [...Array(6).fill("wrong_password"), ...Array(6).fill("too_many_tries")]);
  assert.equal((await thief.ask("room:enter", { code: room.code, password: "1234" })).error, "too_many_tries");
  assert.equal((await connect(person()).ask("room:enter", { code: room.code, password: "1234" })).ok, true, "others still can");

  const guesser = connect(person());
  const found = [];
  for (let i = 0; i < 17; i += 1) found.push((await guesser.ask("room:enter", { code: String(10000000 + i) })).error);
  assert.deepEqual([...new Set(found)], ["not_found", "too_many_tries"]);
});

test("a room is gone with its game", async () => {
  for (const game of GAMES) {
    const host = connect(person());
    const { gameId, room } = await create(host, game);
    await host.ask(`${game}:leave`, { gameId });
    await new Promise((done) => setTimeout(done, 10));
    const gone = !SOCKETS[game].hostFor(io).games.has(gameId);
    assert.equal(gone, true, game);
    assert.equal(database.rows.has(room.code), false, game);
    assert.equal((await connect(person()).ask("room:enter", { code: room.code })).error, "not_found", game);
  }
});

test("odd messages are answered, and nothing is thrown", async () => {
  const { ask } = connect(person());
  for (const odd of [{ toString: 1 }, [], {}, true, null, 7, "text", "__proto__", "constructor", "1".repeat(9000)]) {
    for (const payload of [odd, { code: odd }, { game: odd, gameId: odd }, { game: "ludo", gameId: "nothing", password: odd }]) {
      assert.equal((await ask("room:enter", payload)).ok, false);
      assert.equal((await ask("room:get", payload)).ok, false);
      assert.equal((await ask("room:password", payload)).ok, false);
    }
  }
});

test("nobody without an account", async () => {
  const { ask } = connect(null);
  assert.equal((await ask("room:enter", { code: "12345678" })).error, "auth");
});
