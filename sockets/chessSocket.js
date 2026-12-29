// Chess over Socket.IO. Games are hosted by the server (see ./chess/host.js
// and ./chess/core.js): clients send intents and receive the authoritative
// `chess:state`. The same shape as Ludo (./ludoSocket.js).
//
// Client -> server (every event takes an optional ack callback):
//   chess:create        { opponent: { kind: bot|local|invite|open, level?, profileId?, name?, avatar? }, color?, host? }
//   chess:join          { gameId }                 open the board (players) / view it
//   chess:accept        { gameId }                 take the free seat; the game starts
//   chess:invites:dismiss { gameId }               decline an invite
//   chess:invite        { gameId, to }             host: invite a connect
//   chess:reinvite      { gameId }                 nudge the other player back
//   chess:start         { gameId, level? }         host: play the computer instead of waiting
//   chess:move          { gameId, ply, from, to, promotion? }  also the computer's moves (worked out by the player's device)
//   chess:undo / chess:draw / chess:resign { gameId }
//   chess:answer        { gameId, what: draw|takeback|rematch, yes }
//   chess:rematch / chess:restart { gameId }
//   chess:pause / chess:resume    { gameId }
//   chess:replace:bot   { gameId, level? }         the computer takes over for an opponent who is away
//   chess:seat:update   { gameId, playerIndex, name?, avatar?, level? }
//   chess:leave         { gameId }                 ends the game (a running game with a person counts as lost)
//   chess:board:closed  { gameId }                 left the board but kept the seat (saved for later)
//   chess:state:get     { gameId }
//   chess:ping          { gameId? }                health probe + presence heartbeat
//   chess:games:get / chess:invites:get
// Server -> client: chess:state, chess:games, chess:invites, chess:invite,
//   chess:game:removed, chess:seat:replaced, chess:error

const { createChessHost } = require("./chess/host");
const store = require("./chess/store");
const { createCluster } = require("./ludo/cluster");
const { withRooms } = require("./rooms/withRooms");
const { str, gameIdOf, NO_GAME, TOO_FAST, createAskLimits, createWatchedRooms, lightGames, openInvites } = require("./ludo/guard");
const { profileIdOf } = require("./socketAuth");

const LOUD_EVENTS = new Set(["action-error", "hook-error", "save-failed", "restore-failed", "restore-move-failed"]);
const log = (event, data) => {
  if (LOUD_EVENTS.has(event)) console.error(`[chess] ${event}`, data);
};

const runtimes = new WeakMap(); // io -> { host, cluster }

const { mayOpen, mayAct } = createAskLimits();

const room = (gameId) => `chess_${gameId}`;
const userRoom = (profileId) => `user_${profileId}`;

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
            io.to(userRoom(pid)).emit("chess:invites", { invites });
          } catch (_e) {}
        }, 60),
      );
    },
  };
  const host = withRooms(createChessHost({ io, store, hooks, log }), { game: "chess", io, roomOf: room, store });
  const cluster = createCluster(host, { path: "/__internal/chess" });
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
  "chess:join": "join",
  "chess:accept": "accept",
  "chess:state:get": "state",
};
const SIMPLE = {
  "chess:invites:dismiss": "decline",
  "chess:invite": "invite",
  "chess:reinvite": "reinvite",
  "chess:start": "start",
  "chess:move": "move",
  "chess:undo": "undo",
  "chess:draw": "draw",
  "chess:resign": "resign",
  "chess:answer": "answer",
  "chess:rematch": "rematch",
  "chess:restart": "restart",
  "chess:pause": "pause",
  "chess:resume": "resume",
  "chess:replace:bot": "replaceBot",
  "chess:seat:update": "updateSeat",
};

function chessSocket(io, socket, profileId) {
  const runtime = runtimeFor(io);
  const pid = (() => {
    const raw = str(profileId || profileIdOf(socket));
    return raw && raw !== "null" && raw !== "undefined" ? raw : "";
  })();
  const { joined, enterRoom, exitRoom } = createWatchedRooms(socket, room); // the games this socket is in
  const ctx = { socketId: socket.id };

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
      socket.emit("chess:error", {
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

  /** Registers a handler for `(payload, ack)`, where the payload may be left out. */
  const on = (event, handler) => {
    socket.on(event, (payload, ack) => {
      if (typeof payload === "function") return handler({}, payload);
      return handler(payload && typeof payload === "object" ? payload : {}, ack);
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
          socket.emit("chess:game:removed", { gameId, reason: "not_found", serverTs: Date.now() });
        }
        if (result?.error === "password") exitRoom(gameId);
        reportError(result, gameId);
      } else if (result.state) {
        socket.emit("chess:state", result.state);
      }
      return reply(ack, result);
    });
  });

  Object.entries(SIMPLE).forEach(([event, action]) => {
    on(event, async (payload, ack) => {
      const gameId = gameIdOf(payload.gameId);
      if (!gameId) return reply(ack, NO_GAME);
      if (needsAuth(ack)) return undefined;
      if (!mayAct(pid)) return reply(ack, TOO_FAST);
      const result = await call(action, gameId, payload);
      if (!result?.ok) reportError(result, gameId);
      return reply(ack, result);
    });
  });

  on("chess:create", async (payload, ack) => {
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
      socket.emit("chess:state", result.state);
    }
    reply(ack, result);
  });

  on("chess:leave", async (payload, ack) => {
    const gameId = gameIdOf(payload.gameId);
    if (!gameId) return reply(ack, NO_GAME);
    if (needsAuth(ack)) return undefined;
    if (!mayAct(pid)) return reply(ack, TOO_FAST);
    const result = await call("leave", gameId, payload);
    exitRoom(gameId);
    return reply(ack, result);
  });

  on("chess:board:closed", async (payload, ack) => {
    const gameId = gameIdOf(payload.gameId);
    if (!gameId) return reply(ack, { ok: false });
    exitRoom(gameId);
    if (!mayAct(pid)) return reply(ack, TOO_FAST);
    const result = pid ? await call("away", gameId, payload) : { ok: true };
    return reply(ack, result);
  });

  // Health probe for the client's "reconnecting" overlay; with a gameId it is
  // also the presence heartbeat that keeps the player's seat online.
  on("chess:ping", (payload, ack) => {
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

  on("chess:games:get", async (_payload, ack) => {
    if (!pid) return reply(ack, { ok: false, games: [] });
    if (!mayOpen(pid)) return reply(ack, { ...TOO_FAST, games: [] });
    const games = await collectGames(runtime, pid);
    socket.emit("chess:games", { games });
    return reply(ack, { ok: true, games });
  });

  on("chess:invites:get", async (_payload, ack) => {
    if (!pid) return reply(ack, { ok: false, invites: [] });
    if (!mayOpen(pid)) return reply(ack, { ...TOO_FAST, invites: [] });
    const invites = await collectInvites(runtime, pid);
    socket.emit("chess:invites", { invites });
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
        if (invites.length) socket.emit("chess:invites", { invites });
      })
      .catch(() => {});
  }
}

/** Internal route other API servers use to reach the games this one owns. */
chessSocket.attachRelayRoute = (app, io) => runtimeFor(io).cluster.attachRoute(app);

/** Asks the server that runs a game, for ./roomSocket.js. */
chessSocket.clusterFor = (io) => runtimeFor(io).cluster;

/** Test helper: the host behind an io instance. */
chessSocket.hostFor = (io) => runtimeFor(io).host;

module.exports = chessSocket;
