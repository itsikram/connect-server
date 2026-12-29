// Puts a room around the games of one kind: an ID to join by, and an optional
// password. It stands in front of the game's host (the host itself knows
// nothing of rooms) on the server that runs the game, so nobody gets past it:
// not with the address of a game, and not through another server.
//
//   roomInfo   { gameId }              a player: the ID of a game that waits for players
//   roomLock   { gameId, password }    the host: set a password, or "" for none
//   roomEnter  { gameId, password? }   take a seat with the ID (../roomSocket.js finds the game)
const { createCounter } = require("../../utils/limits");
const { createGameRules } = require("../ludo/guard");
const { profileIdOf } = require("../socketAuth");
const { sharedRegistry, passwordOf, matches, PASSWORD } = require("./registry");

const str = (value) => (value == null ? "" : String(value));
const fail = (error, message) => ({ ok: false, error, message });

const CLOSED = fail("not_found", "This room is closed.");
const STARTED = fail("started", "This game has already started.");
const NEEDS_PASSWORD = fail("password", "This room has a password. Ask the host for it.");
const WRONG_PASSWORD = fail("wrong_password", "Wrong password. Try again.");
const TOO_MANY_TRIES = fail("too_many_tries", "Too many wrong passwords. Try again in ten minutes.");
const NOT_CHECKED = fail("unavailable", "Couldn't reach the room. Try again.");

// Somebody who forgot it tries three or four times. A room is guessed at by
// everybody together, so it has its own count.
const TRIES_MS = 10 * 60 * 1000;
const MAX_TRIES = 6;
const MAX_TRIES_PER_ROOM = 60;

// What a stranger may ask of a game they know the address of.
const FOR_STRANGERS = new Set(["join", "accept", "state", "presence"]);

const seatedIn = (g) => g.seats.filter((seat) => seat.kind === "human").map((seat) => str(seat.profileId));
const isPlayer = (g, me) => Boolean(me) && (str(g.hostId) === me || seatedIn(g).includes(me));
const isInvited = (g, me) =>
  Boolean(me) && (Boolean(g.invites?.has(me)) || g.seats.some((seat) => str(seat.invited?.profileId) === me));
const waits = (g) => g.status === "lobby" && g.mode !== "local" && g.seats.some((seat) => seat.kind === "open");

/**
 * host: what create<Game>Host() returns. game: its key ("ludo").
 * io and roomOf(gameId) name the players' connections, to end those of
 * strangers who watch when the host sets a password.
 */
function withRooms(host, { game, io = null, roomOf = null, store = null, registry = sharedRegistry(), now } = {}) {
  const rules = createGameRules({ store, now });
  const triesBy = createCounter({ windowMs: TRIES_MS, now });
  const triesIn = createCounter({ windowMs: TRIES_MS, now });

  /** The game, loaded from the database if need be, or null. */
  const load = async (gameId) => {
    if (!gameId) return null;
    if (!host.games.has(gameId)) await host.handle("state", "", { gameId });
    const g = host.games.get(gameId);
    return g && !g.removed ? g : null;
  };

  const shown = (room, g, me) => ({
    game,
    gameId: room.gameId,
    code: room.code,
    locked: Boolean(room.secret),
    isHost: str(g.hostId) === me,
  });

  const info = async (me, gameId) => {
    const g = await load(gameId);
    if (!g) return CLOSED;
    if (!isPlayer(g, me)) return fail("not_member", "You're not in this game.");
    if (!waits(g)) return { ok: true, gameId, room: null };
    return { ok: true, gameId, room: shown(await registry.open(game, gameId, g.hostId), g, me) };
  };

  // Who only watches a game leaves it when it gets a password.
  const endWatching = (g) => {
    const name = roomOf?.(g.gameId);
    const ids = name ? io?.sockets?.adapter?.rooms?.get(name) : null;
    [...(ids || [])].forEach((id) => {
      const socket = io.sockets.sockets?.get(id);
      const who = socket ? str(profileIdOf(socket)) : "";
      if (socket && !isPlayer(g, who) && !isInvited(g, who)) socket.leave(name);
    });
  };

  const lock = async (me, gameId, value) => {
    const g = await load(gameId);
    if (!g) return CLOSED;
    if (str(g.hostId) !== me) return fail("host_only", "Only the host can set the password.");
    if (!waits(g)) return STARTED;
    const password = passwordOf(value);
    if (password === null) return fail("bad_password", `Use ${PASSWORD.min} to ${PASSWORD.max} characters.`);
    const room = await registry.setPassword(await registry.open(game, gameId, g.hostId), password);
    if (password) endWatching(g);
    return { ok: true, gameId, room: shown(room, g, me) };
  };

  /** null when the password is right. Every try counts at first, so many at the same moment don't slip through. */
  const refusePassword = async (me, gameId, secret, value) => {
    if (value == null || value === "") return NEEDS_PASSWORD;
    const mine = `${me}:${gameId}`;
    if ((triesBy.read(mine)?.count || 0) >= MAX_TRIES || (triesIn.read(gameId)?.count || 0) >= MAX_TRIES_PER_ROOM) return TOO_MANY_TRIES;
    triesBy.add(mine, 1);
    triesIn.add(gameId, 1);
    if (!(await matches(secret, passwordOf(value)))) return WRONG_PASSWORD;
    triesBy.add(mine, -1);
    triesIn.add(gameId, -1);
    return null;
  };

  const enter = async (me, payload, ctx) => {
    const gameId = str(payload.gameId);
    const g = await load(gameId);
    const room = await registry.byGame(game, gameId);
    if (!g) {
      if (room) await registry.drop(room);
      return CLOSED;
    }
    const seat = () => host.handle("accept", me, { gameId }, ctx);
    if (isPlayer(g, me) || isInvited(g, me)) return seat();
    if (!waits(g)) return STARTED;
    if (room?.secret) {
      const refused = await refusePassword(me, gameId, room.secret, payload.password);
      if (refused) return refused;
    }
    // The host gave this person the ID, so a seat kept for somebody who did not
    // come is theirs when there is no other.
    const free = g.seats.some((one) => one.kind === "open" && !one.invited);
    const kept = g.seats.find((one) => one.kind === "open" && one.invited);
    if (!free && kept) {
      const refused = await rules.refuseBlocked(me, seatedIn(g));
      if (refused) return refused;
      await host.handle("decline", str(kept.invited?.profileId), { gameId });
    }
    return seat();
  };

  /** Its last player left and the game is gone: nobody shall find an empty room. */
  const forget = async (gameId) => {
    try {
      const room = await registry.byGame(game, gameId);
      if (room) await registry.drop(room);
    } catch (_e) {
      // enter() finds out later, or the row gets too old.
    }
  };

  const ACTIONS = {
    roomInfo: (me, payload) => info(me, str(payload.gameId)),
    roomLock: (me, payload) => lock(me, str(payload.gameId), payload.password),
    roomEnter: enter,
  };

  /** A refusal, or null. */
  const refuseStranger = async (me, gameId) => {
    const g = await load(gameId);
    if (!g || isPlayer(g, me) || isInvited(g, me)) return null;
    const room = await registry.byGame(game, gameId);
    return room?.secret ? { ...NEEDS_PASSWORD, gameId } : null;
  };

  const handle = async (action, profileId, payload = {}, ctx = {}) => {
    const me = str(profileId);
    const own = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
    try {
      if (own) return me ? await own(me, payload || {}, ctx || {}) : fail("auth", "Sign in to play.");
      if (FOR_STRANGERS.has(action)) {
        const refused = await refuseStranger(me, str(payload?.gameId));
        if (refused) return refused;
      }
    } catch (error) {
      console.error(`[rooms] ${game} ${action} failed`, error?.message || error);
      return NOT_CHECKED;
    }
    const gameId = str(payload?.gameId);
    const wasHere = host.games.has(gameId);
    const result = await host.handle(action, profileId, payload, ctx);
    if (wasHere && !host.games.has(gameId)) forget(gameId);
    return result;
  };

  return { ...host, handle };
}

module.exports = { withRooms };
