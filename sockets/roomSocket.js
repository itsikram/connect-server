// Room IDs over Socket.IO, the same for every game. What a room is and who gets
// in is in ./rooms/withRooms.js; this finds the game an ID stands for.
//
// Client -> server (every event answers through its ack):
//   room:get      { game, gameId }             a player: { room: { game, gameId, code, locked, isHost } | null }
//   room:password { game, gameId, password }   the host: "" takes the password away
//   room:enter    { code, password? }          take a seat: { ok, game, gameId, seat }
//                 { game, gameId, password }   the same for somebody who has the link
//   Refusals of room:enter: not_found, password, wrong_password, too_many_tries, started, full, blocked ...
const { createCounter, createLimit } = require("../utils/limits");
const { sharedRegistry, codeOf } = require("./rooms/registry");
const { str, gameIdOf, NO_GAME, TOO_FAST } = require("./ludo/guard");
const { profileIdOf } = require("./socketAuth");

const GAMES = {
  ludo: require("./ludoSocket"),
  chess: require("./chessSocket"),
  carrom: require("./carromSocket"),
  police: require("./policeSocket"),
  callbreak: require("./callbreakSocket"),
  pool: require("./poolSocket"),
};
const gameOf = (key) => (typeof key === "string" && Object.prototype.hasOwnProperty.call(GAMES, key) ? key : "");

const MINUTE = 60 * 1000;
const NO_ROOM = { ok: false, error: "not_found", message: "No open room has this ID. Check the number and try again." };
const BAD_CODE = { ok: false, error: "bad_code", message: "A room ID has 8 digits." };
const GUESSING = { ok: false, error: "too_many_tries", message: "Too many wrong room IDs. Try again in ten minutes." };

// A page asks once when it opens. Somebody who mistypes an ID tries a few times.
const mayAsk = createLimit({ windowMs: MINUTE, max: 60 });
const mayEnter = createLimit({ windowMs: MINUTE, max: 20 });
const wrongIds = createCounter({ windowMs: 10 * MINUTE });
const MAX_WRONG_IDS = 15;

function roomSocket(io, socket, profileId, { registry = sharedRegistry() } = {}) {
  const me = (() => {
    const id = str(profileId || profileIdOf(socket));
    return id && id !== "null" && id !== "undefined" ? id : "";
  })();
  const ctx = { socketId: socket.id };

  const on = (event, may, handler) => {
    socket.on(event, async (payload, ack) => {
      const [data, answer] = typeof payload === "function" ? [{}, payload] : [payload && typeof payload === "object" ? payload : {}, ack];
      let result;
      try {
        if (!me) result = { ok: false, error: "auth", message: "Sign in to play." };
        else if (!may(me)) result = TOO_FAST;
        else result = await handler(data);
      } catch (error) {
        console.error(`[rooms] ${event} failed`, error?.message || error);
        result = { ok: false, error: "unavailable", message: "Couldn't reach the room. Try again." };
      }
      if (typeof answer === "function") answer(result);
    });
  };

  /** Asks the server that runs the game. */
  const ask = (game, gameId, action, payload) =>
    GAMES[game].clusterFor(io).call(gameId, action, me, { ...payload, gameId }, ctx);

  const onGame = (action) => (data) => {
    const game = gameOf(data.game);
    const gameId = gameIdOf(data.gameId);
    return game && gameId ? ask(game, gameId, action, { password: data.password }) : NO_GAME;
  };

  on("room:get", mayAsk, onGame("roomInfo"));
  on("room:password", mayAsk, onGame("roomLock"));

  on("room:enter", mayEnter, async (data) => {
    let game = gameOf(data.game);
    let gameId = gameIdOf(data.gameId);
    if (data.code != null) {
      const code = codeOf(data.code);
      if (!code) return BAD_CODE;
      if ((wrongIds.read(me)?.count || 0) >= MAX_WRONG_IDS) return GUESSING;
      const room = await registry.byCode(code);
      if (!room) {
        wrongIds.add(me, 1);
        return NO_ROOM;
      }
      game = gameOf(room.game);
      gameId = room.gameId;
    }
    if (!game || !gameId) return NO_GAME;
    const { ok, error, message, seat } = await ask(game, gameId, "roomEnter", { password: data.password });
    // The board asks for the game itself when it opens.
    return ok ? { ok, game, gameId, seat } : { ok: false, error, message, game };
  });
}

module.exports = roomSocket;
