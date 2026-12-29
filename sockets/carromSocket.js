// Carrom over Socket.IO. Games are hosted by the server (see ./carrom/host.js
// and ./carrom/core.js): clients send intents and receive the authoritative
// `carrom:state`. The same shape as chess (./chessSocket.js), plus the live aim.
//
// Client -> server (every event takes an optional ack callback):
//   carrom:create        { opponent: { kind: bot|local|invite|open, level?, profileId?, name?, avatar? },
//                          variant: classic|points, color?, host? }
//   carrom:join          { gameId }                 open the board (players) / view it
//   carrom:accept        { gameId }                 take the free seat; the game starts
//   carrom:invites:dismiss { gameId }               decline an invite
//   carrom:invite        { gameId, to }             host: invite a connect
//   carrom:reinvite      { gameId }                 nudge the other player back
//   carrom:start         { gameId, level? }         host: play the computer instead of waiting
//   carrom:shoot         { gameId, shots, x, dx, dy, power }  also the computer's shots (worked out by the player's device)
//   carrom:aim           { gameId, x, dx?, dy?, power? }      where the striker is and points; many a second, some get lost
//   carrom:resign        { gameId }
//   carrom:answer        { gameId, what: rematch, yes }
//   carrom:rematch / carrom:restart { gameId }
//   carrom:pause / carrom:resume    { gameId }
//   carrom:replace:bot   { gameId, level? }         the computer takes over for an opponent who is away
//   carrom:seat:update   { gameId, playerIndex, name?, avatar?, level? }
//   carrom:leave         { gameId }                 ends the game (a running game with a person counts as lost)
//   carrom:board:closed  { gameId }                 left the board but kept the seat (saved for later)
//   carrom:state:get     { gameId }
//   carrom:ping          { gameId? }                health probe + presence heartbeat
//   carrom:games:get / carrom:invites:get
// Server -> client: carrom:state, carrom:aim, carrom:games, carrom:invites, carrom:invite,
//   carrom:game:removed, carrom:seat:replaced, carrom:error

const { createCarromHost } = require("./carrom/host");
const store = require("./carrom/store");
const { createCluster } = require("./ludo/cluster");
const { withRooms } = require("./rooms/withRooms");
const { str, gameIdOf, NO_GAME, TOO_FAST, createAskLimits, createWatchedRooms, lightGames, openInvites } = require("./ludo/guard");
const { profileIdOf } = require("./socketAuth");

// What one connection may send. A player's screen stays far below both; the
// first is passed on to other servers and screens, the second costs processor time.
const AIMS = { perSecond: 15, atOnce: 5 };
const SHOTS = { perSecond: 5, atOnce: 10 };

const LOUD_EVENTS = new Set(["action-error", "hook-error", "save-failed", "restore-failed"]);
const log = (event, data) => {
  if (LOUD_EVENTS.has(event)) console.error(`[carrom] ${event}`, data);
};

const runtimes = new WeakMap(); // io -> { host, cluster }

const { mayOpen, mayAct } = createAskLimits();

const room = (gameId) => `carrom_${gameId}`;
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
            io.to(userRoom(pid)).emit("carrom:invites", { invites });
          } catch (_e) {}
        }, 60),
      );
    },
  };
  const host = withRooms(createCarromHost({ io, store, hooks, log }), { game: "carrom", io, roomOf: room, store });
  const cluster = createCluster(host, { path: "/__internal/carrom" });
  runtime = { io, host, cluster };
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
  answers.forEach((answer) => (answer?.games || []).forEach((game) => byGame.set(game.gameId, game)));
  saved.forEach((game) => {
    if (!byGame.has(game.gameId)) byGame.set(game.gameId, { ...game, saved: true });
  });
  return lightGames([...byGame.values()].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)));
};

const OPEN_BOARD = {
  "carrom:join": "join",
  "carrom:accept": "accept",
  "carrom:state:get": "state",
};
const SIMPLE = {
  "carrom:invites:dismiss": "decline",
  "carrom:invite": "invite",
  "carrom:reinvite": "reinvite",
  "carrom:start": "start",
  "carrom:shoot": "shoot",
  "carrom:resign": "resign",
  "carrom:answer": "answer",
  "carrom:rematch": "rematch",
  "carrom:restart": "restart",
  "carrom:pause": "pause",
  "carrom:resume": "resume",
  "carrom:replace:bot": "replaceBot",
  "carrom:seat:update": "updateSeat",
};

function carromSocket(io, socket, profileId) {
  const runtime = runtimeFor(io);
  const pid = (() => {
    const raw = str(profileId || profileIdOf(socket));
    return raw && raw !== "null" && raw !== "undefined" ? raw : "";
  })();
  const { joined, enterRoom, exitRoom } = createWatchedRooms(socket, room); // the games this socket is in
  const ctx = { socketId: socket.id };
  const mayAim = allowance(AIMS);
  const mayShoot = allowance(SHOTS);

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
      socket.emit("carrom:error", {
        gameId: gameId || result.gameId || null,
        error: result.error,
        message: result.message,
      });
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
    socket.on(event, async (payload, ack) => {
      const [data, answer] = typeof payload === "function" ? [{}, payload] : [payload && typeof payload === "object" ? payload : {}, ack];
      try {
        await handler(data, answer);
      } catch (error) {
        log("action-error", { event, error: error?.message });
        reply(answer, { ok: false, error: "bad_request", message: "Something went wrong." });
      }
    });
  };

  // Opening a board: join the room first so no broadcast is missed, then ask
  // the game host; a game that doesn't exist releases the room again.
  Object.entries(OPEN_BOARD).forEach(([event, action]) => {
    on(event, async (payload, ack) => {
      const gameId = gameIdOf(payload.gameId);
      if (!gameId) return reply(ack, NO_GAME);
      if (needsAuth(ack)) return undefined;
      if (!mayOpen(pid)) return reply(ack, TOO_FAST);
      enterRoom(gameId);
      const result = await call(action, gameId, payload);
      if (!result?.ok) {
        if (result?.error === "not_found") {
          exitRoom(gameId);
          socket.emit("carrom:game:removed", { gameId, reason: "not_found", serverTs: Date.now() });
        }
        if (result?.error === "password") exitRoom(gameId);
        reportError(result, gameId);
      } else if (result.state) {
        socket.emit("carrom:state", result.state);
      }
      return reply(ack, result);
    });
  });

  Object.entries(SIMPLE).forEach(([event, action]) => {
    on(event, async (payload, ack) => {
      const gameId = gameIdOf(payload.gameId);
      if (!gameId) return reply(ack, NO_GAME);
      if (needsAuth(ack)) return undefined;
      if ((action === "shoot" && !mayShoot()) || !mayAct(pid)) return reply(ack, { ...TOO_FAST, gameId });
      const result = await call(action, gameId, payload);
      if (!result?.ok) reportError(result, gameId);
      return reply(ack, result);
    });
  });

  // A lost aim is replaced by the next one, so nobody is told when one is
  // refused: bad ones and those that come too fast stop here.
  on("carrom:aim", (payload, ack) => {
    const { x, dx, dy, power } = payload;
    const gameId = gameIdOf(payload.gameId);
    const wellFormed = Number.isInteger(x) && [dx, dy, power].every((value) => value == null || Number.isInteger(value));
    if (!pid || !gameId || !wellFormed || !mayAim()) return reply(ack, { ok: false });
    call("aim", gameId, { x, dx, dy, power }).then((result) => reply(ack, { ok: Boolean(result?.ok) }), () => {});
    return undefined;
  });

  on("carrom:create", async (payload, ack) => {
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
      socket.emit("carrom:state", result.state);
    }
    reply(ack, result);
  });

  on("carrom:leave", async (payload, ack) => {
    const gameId = gameIdOf(payload.gameId);
    if (!gameId) return reply(ack, NO_GAME);
    if (needsAuth(ack)) return undefined;
    if (!mayAct(pid)) return reply(ack, TOO_FAST);
    const result = await call("leave", gameId, payload);
    exitRoom(gameId);
    return reply(ack, result);
  });

  on("carrom:board:closed", async (payload, ack) => {
    const gameId = gameIdOf(payload.gameId);
    if (!gameId) return reply(ack, { ok: false });
    exitRoom(gameId);
    if (!mayAct(pid)) return reply(ack, TOO_FAST);
    const result = pid ? await call("away", gameId, payload) : { ok: true };
    return reply(ack, result);
  });

  // Health probe for the client's "reconnecting" overlay; with a gameId it is
  // also the presence heartbeat that keeps the player's seat online.
  on("carrom:ping", (payload, ack) => {
    reply(ack, { serverTs: Date.now() });
    const gameId = gameIdOf(payload.gameId);
    if (!pid || !gameId || !(joined.has(gameId) || mayOpen(pid))) return;
    if (!joined.has(gameId)) enterRoom(gameId);
    call("presence", gameId, {})
      .then((result) => {
        if (result?.error === "not_found" || result?.error === "password") exitRoom(gameId);
      })
      .catch(() => {});
  });

  on("carrom:games:get", async (_payload, ack) => {
    if (!pid) return reply(ack, { ok: false, games: [] });
    if (!mayOpen(pid)) return reply(ack, { ...TOO_FAST, games: [] });
    const games = await collectGames(runtime, pid);
    socket.emit("carrom:games", { games });
    return reply(ack, { ok: true, games });
  });

  on("carrom:invites:get", async (_payload, ack) => {
    if (!pid) return reply(ack, { ok: false, invites: [] });
    if (!mayOpen(pid)) return reply(ack, { ...TOO_FAST, invites: [] });
    const invites = await collectInvites(runtime, pid);
    socket.emit("carrom:invites", { invites });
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
        if (invites.length) socket.emit("carrom:invites", { invites });
      })
      .catch(() => {});
  }
}

/** Internal route other API servers use to reach the games this one owns. */
carromSocket.attachRelayRoute = (app, io) => runtimeFor(io).cluster.attachRoute(app);

/** Asks the server that runs a game, for ./roomSocket.js. */
carromSocket.clusterFor = (io) => runtimeFor(io).cluster;

/** The rooms of this server, for Routes/agoraRoutes.js. */
carromSocket.hostFor = (io) => runtimeFor(io).host;

module.exports = carromSocket;
