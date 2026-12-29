// Chor Police, Call Break and 8 Ball Pool over Socket.IO. Games are hosted by
// the server (see ./host.js and ./core.js): clients send intents and receive
// the authoritative `<key>:state`, made for them alone. The same shape as
// carrom (../carromSocket.js). <key> is police, callbreak or pool.
//
// Client -> server (every event takes an optional ack callback):
//   <key>:create        { seats: [one per other seat: { kind: bot|local|invite|open, level?, profileId?, name?, avatar? }],
//                         options, host? }
//   <key>:join          { gameId }                 open the table (players) / view it
//   <key>:accept        { gameId }                 take a free seat
//   <key>:invites:dismiss { gameId }               decline an invite
//   <key>:invite        { gameId, to, seat? }      host: invite a connect
//   <key>:reinvite      { gameId }                 nudge the others back
//   <key>:start         { gameId, level? }         host: the computer takes the free seats
//   <key>:move          { gameId, seq, move }
//   <key>:aim           { gameId, aim }            pool: many a second, some get lost
//   <key>:resign        { gameId }                 games for two
//   <key>:answer        { gameId, what: rematch, yes }
//   <key>:rematch / <key>:restart { gameId }
//   <key>:pause / <key>:resume    { gameId }
//   <key>:replace:bot   { gameId, playerIndex?, level? }  the computer takes over for somebody who is away
//   <key>:seat:update   { gameId, playerIndex, name?, avatar?, level? }
//   <key>:leave         { gameId }
//   <key>:board:closed  { gameId }                 left the table but kept the seat (saved for later)
//   <key>:state:get     { gameId }
//   <key>:ping          { gameId? }                health probe + presence heartbeat
//   <key>:games:get / <key>:invites:get
// Server -> client: <key>:state, aim, games, invites, invite, game:removed, seat:replaced, error

const { createParlorHost } = require("./host");
const { createParlorStore } = require("./store");
const { createCluster } = require("../ludo/cluster");
const { withRooms } = require("../rooms/withRooms");
const { str, gameIdOf, NO_GAME, TOO_FAST, createAskLimits, createWatchedRooms, lightGames, openInvites } = require("../ludo/guard");
const { profileIdOf } = require("../socketAuth");

// What one connection may send. A player's screen stays far below both; the
// first is passed on to other servers and screens, the second costs processor time.
const AIMS = { perSecond: 15, atOnce: 5 };
const MOVES = { perSecond: 5, atOnce: 10 };
const MAX_AIM_LENGTH = 400;

// Answers that say: this person has no business at the table.
const NOT_IN = new Set(["not_found", "not_member", "password"]);

const LOUD_EVENTS = new Set(["action-error", "hook-error", "save-failed", "restore-failed"]);

const userRoom = (profileId) => `user_${profileId}`;

/** Says yes `atOnce` times in a row, and after that `perSecond` times a second. */
const allowance = ({ perSecond, atOnce }) => {
  let left = atOnce;
  let at = Date.now();
  return () => {
    const t = Date.now();
    left = Math.min(atOnce, left + (Math.max(0, t - at) / 1000) * perSecond);
    at = t;
    if (left < 1) return false;
    left -= 1;
    return true;
  };
};

const OPEN_TABLE = { join: "join", accept: "accept", "state:get": "state" };
const SIMPLE = {
  "invites:dismiss": "decline",
  invite: "invite",
  reinvite: "reinvite",
  start: "start",
  move: "move",
  resign: "resign",
  answer: "answer",
  rematch: "rematch",
  restart: "restart",
  pause: "pause",
  resume: "resume",
  "replace:bot": "replaceBot",
  "seat:update": "updateSeat",
};

/**
 * The server side of one game. `game` is its definition (see ./core.js);
 * `store` and `timings` are only given by tests.
 */
function createParlorSocket(game, { store = createParlorStore(game.key), timings } = {}) {
  const { key } = game;
  const named = (event) => `${key}:${event}`;
  const room = (gameId) => `${key}_${gameId}`;
  const log = (event, data) => {
    if (LOUD_EVENTS.has(event)) console.error(`[${key}] ${event}`, data);
  };
  const runtimes = new WeakMap(); // io -> { host, cluster }
  const { mayOpen, mayAct } = createAskLimits();

  const runtimeFor = (io) => {
    let runtime = runtimes.get(io);
    if (runtime) return runtime;
    const inviteTimers = new Map();
    const hooks = {
      // The invite list a player sees spans games owned by every server.
      onInvitesChanged: (profileId) => {
        const pid = str(profileId);
        if (!pid || inviteTimers.has(pid)) return;
        inviteTimers.set(
          pid,
          setTimeout(async () => {
            inviteTimers.delete(pid);
            const invites = await collectInvites(runtime, pid);
            try {
              io.to(userRoom(pid)).emit(named("invites"), { invites });
            } catch (_e) {}
          }, 60),
        );
      },
    };
    const host = withRooms(createParlorHost({ game, io, store, hooks, log, timings }), { game: key, io, roomOf: room, store });
    const cluster = createCluster(host, { path: `/__internal/${key}` });
    runtime = { host, cluster };
    runtimes.set(io, runtime);
    return runtime;
  };

  const collectInvites = async (runtime, profileId) => {
    const answers = await runtime.cluster.callAll("invites", profileId);
    const byGame = new Map();
    answers.forEach((answer) => {
      (answer?.invites || []).forEach((invite) => {
        const previous = byGame.get(invite.gameId);
        if (!previous || Number(invite.ts) > Number(previous.ts)) byGame.set(invite.gameId, invite);
      });
    });
    return openInvites(store, profileId, [...byGame.values()].sort((a, b) => Number(b.ts) - Number(a.ts)));
  };

  const collectGames = async (runtime, profileId) => {
    const [answers, saved] = await Promise.all([
      runtime.cluster.callAll("games", profileId),
      runtime.host.savedSummaries(profileId),
    ]);
    const byGame = new Map();
    answers.forEach((answer) => (answer?.games || []).forEach((one) => byGame.set(one.gameId, one)));
    saved.forEach((one) => {
      if (!byGame.has(one.gameId)) byGame.set(one.gameId, { ...one, saved: true });
    });
    return lightGames([...byGame.values()].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)));
  };

  const connect = (io, socket, profileId) => {
    const runtime = runtimeFor(io);
    const pid = (() => {
      const raw = str(profileId || profileIdOf(socket));
      return raw && raw !== "null" && raw !== "undefined" ? raw : "";
    })();
    const { joined, enterRoom, exitRoom } = createWatchedRooms(socket, room); // the games this socket is in
    const ctx = { socketId: socket.id };
    const mayAim = allowance(AIMS);
    const mayMove = allowance(MOVES);

    if (pid) {
      try {
        socket.join(userRoom(pid));
      } catch (_e) {}
    }

    const reply = (ack, result) => {
      if (typeof ack === "function") {
        try {
          ack(result);
        } catch (_e) {}
      }
    };

    const reportError = (result, gameId) => {
      if (result && !result.ok) {
        socket.emit(named("error"), { gameId: gameId || result.gameId || null, error: result.error, message: result.message });
      }
    };

    const call = (action, gameId, payload) =>
      runtime.cluster.call(gameId, action, pid, { ...(payload || {}), gameId }, ctx);

    const needsAuth = (ack) => {
      if (pid) return false;
      reply(ack, { ok: false, error: "auth", message: "Sign in to play." });
      return true;
    };

    /**
     * Registers a handler for `(payload, ack)`, where the payload may be left
     * out. Whatever goes wrong in it is answered: nobody else would catch it.
     */
    const on = (event, handler) => {
      socket.on(named(event), async (payload, ack) => {
        const [data, answer] = typeof payload === "function" ? [{}, payload] : [payload && typeof payload === "object" ? payload : {}, ack];
        try {
          await handler(data, answer);
        } catch (error) {
          log("action-error", { event, error: error?.message });
          reply(answer, { ok: false, error: "bad_request", message: "Something went wrong." });
        }
      });
    };

    // Opening a table: join the room first so nothing is missed, then ask the
    // game host; somebody who has no business there leaves the room again.
    Object.entries(OPEN_TABLE).forEach(([event, action]) => {
      on(event, async (payload, ack) => {
        const gameId = gameIdOf(payload.gameId);
        if (!gameId) return reply(ack, NO_GAME);
        if (needsAuth(ack)) return undefined;
        if (!mayOpen(pid)) return reply(ack, TOO_FAST);
        enterRoom(gameId);
        const result = await call(action, gameId, payload);
        if (!result?.ok) {
          if (NOT_IN.has(result?.error)) exitRoom(gameId);
          if (result?.error === "not_found") {
            socket.emit(named("game:removed"), { gameId, reason: "not_found", serverTs: Date.now() });
          }
          reportError(result, gameId);
        } else if (result.state) {
          socket.emit(named("state"), result.state);
        }
        return reply(ack, result);
      });
    });

    Object.entries(SIMPLE).forEach(([event, action]) => {
      on(event, async (payload, ack) => {
        const gameId = gameIdOf(payload.gameId);
        if (!gameId) return reply(ack, NO_GAME);
        if (needsAuth(ack)) return undefined;
        if ((action === "move" && !mayMove()) || !mayAct(pid)) return reply(ack, { ...TOO_FAST, gameId });
        const result = await call(action, gameId, payload);
        if (!result?.ok) reportError(result, gameId);
        return reply(ack, result);
      });
    });

    // A lost aim is replaced by the next one, so nobody is told when one is
    // refused: bad ones and those that come too fast stop here.
    on("aim", (payload, ack) => {
      const { aim } = payload;
      const gameId = gameIdOf(payload.gameId);
      if (!game.aimProblem || !pid || !gameId || !aim || typeof aim !== "object" || !mayAim()) return reply(ack, { ok: false });
      if (JSON.stringify(aim).length > MAX_AIM_LENGTH) return reply(ack, { ok: false });
      call("aim", gameId, { aim }).then((result) => reply(ack, { ok: Boolean(result?.ok) }), () => {});
      return undefined;
    });

    on("create", async (payload, ack) => {
      if (needsAuth(ack)) return;
      if (!mayOpen(pid)) {
        reply(ack, TOO_FAST);
        return;
      }
      const gameId = runtime.cluster.newLocalGameId();
      enterRoom(gameId);
      const result = await call("create", gameId, payload);
      if (!result?.ok) {
        exitRoom(gameId);
        reportError(result, gameId);
      } else if (result.state) {
        socket.emit(named("state"), result.state);
      }
      reply(ack, result);
    });

    on("leave", async (payload, ack) => {
      const gameId = gameIdOf(payload.gameId);
      if (!gameId) return reply(ack, NO_GAME);
      if (needsAuth(ack)) return undefined;
      if (!mayAct(pid)) return reply(ack, TOO_FAST);
      const result = await call("leave", gameId, payload);
      exitRoom(gameId);
      return reply(ack, result);
    });

    on("board:closed", async (payload, ack) => {
      const gameId = gameIdOf(payload.gameId);
      if (!gameId) return reply(ack, { ok: false });
      exitRoom(gameId);
      if (!mayAct(pid)) return reply(ack, TOO_FAST);
      const result = pid ? await call("away", gameId, payload) : { ok: true };
      return reply(ack, result);
    });

    // Health probe for the client's "reconnecting" overlay; with a gameId it is
    // also the presence heartbeat that keeps the player's seat online.
    on("ping", (payload, ack) => {
      reply(ack, { serverTs: Date.now() });
      const gameId = gameIdOf(payload.gameId);
      if (!pid || !gameId || !(joined.has(gameId) || mayOpen(pid))) return;
      if (!joined.has(gameId)) enterRoom(gameId);
      call("presence", gameId, {})
        .then((result) => {
          if (NOT_IN.has(result?.error)) exitRoom(gameId);
        })
        .catch(() => {});
    });

    on("games:get", async (_payload, ack) => {
      if (!pid) return reply(ack, { ok: false, games: [] });
      if (!mayOpen(pid)) return reply(ack, { ...TOO_FAST, games: [] });
      const games = await collectGames(runtime, pid);
      socket.emit(named("games"), { games });
      return reply(ack, { ok: true, games });
    });

    on("invites:get", async (_payload, ack) => {
      if (!pid) return reply(ack, { ok: false, invites: [] });
      if (!mayOpen(pid)) return reply(ack, { ...TOO_FAST, invites: [] });
      const invites = await collectInvites(runtime, pid);
      socket.emit(named("invites"), { invites });
      return reply(ack, { ok: true, invites });
    });

    socket.on("disconnect", () => {
      if (!pid) return;
      joined.forEach((gameId) => {
        runtime.cluster.call(gameId, "away", pid, { gameId }, ctx).catch(() => {});
      });
      joined.clear();
    });

    // Pending invites as soon as the player connects.
    if (pid) {
      collectInvites(runtime, pid)
        .then((invites) => {
          if (invites.length) socket.emit(named("invites"), { invites });
        })
        .catch(() => {});
    }
  };

  return {
    connect,
    /** Internal route other API servers use to reach the games this one owns. */
    attachRelayRoute: (app, io) => runtimeFor(io).cluster.attachRoute(app),
    /** Asks the server that runs a game, for ../roomSocket.js. */
    clusterFor: (io) => runtimeFor(io).cluster,
    /** The tables of this server, for Routes/agoraRoutes.js. */
    hostFor: (io) => runtimeFor(io).host,
  };
}

module.exports = { createParlorSocket };
