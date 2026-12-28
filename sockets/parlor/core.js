// The table host of Chor Police, Call Break and 8 Ball Pool: seats, lobby,
// invitations, turns, computer players, pause and rematch. What a move means
// belongs to the game's definition (./police.js, ./callbreak.js, ./pool.js).
//
// Identical copies (../../../expo-connect-app/scripts/sync-parlor.js):
//   server/sockets/parlor/core.js       online games (saved by ./host.js)
//   web/src/pages/parlor/lib/core.js    games against the computer and Pass & play, on the device
//   expo-connect-app/src/lib/parlor/core.js   the same, and nearby games hosted on a phone
// Plain JavaScript without anything from Node, and without object spread (the
// website's build loses the exports of a CommonJS file that uses it).
//
// Every state is made for one viewer and sent to `user_<profileId>` as
// `<key>:state`: cards and chits of other seats never leave this file.
"use strict";

const DEFAULT_TIMINGS = {
  presenceTtlMs: 15000,
  sweepMs: 2000,
  tickMs: 250, // computer turns and waits are looked at this often
  botDelayMs: 900,
  idleEvictMs: 15 * 60 * 1000,
  endedEvictMs: 10 * 60 * 1000,
  aimMs: 70,
};

const SEAT_KINDS = ["human", "bot", "local", "open"];
const LEVELS = ["easy", "medium", "hard"];
const LEVEL_NAMES = { easy: "Easy", medium: "Medium", hard: "Hard" };
const MAX_OPEN_GAMES_PER_HOST = 30;

const str = (value) => (value == null ? "" : String(value));
const cleanText = (value, max = 80) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const cleanUrl = (value) => (typeof value === "string" && value.length <= 16384 ? value.trim() : "");
const isHumanId = (value) => {
  const id = str(value);
  return Boolean(id) && id !== "local" && id !== "null" && id !== "undefined" && !id.startsWith("bot-");
};
const levelOf = (value, fallback = "medium") => (LEVELS.includes(value) ? value : fallback);
const fail = (error, message) => ({ ok: false, error, message: message || error });
const assign = Object.assign;
const clone = (value) => JSON.parse(JSON.stringify(value));

const randomHex = (random, length) => {
  let out = "";
  while (out.length < length) out += Math.floor(random() * 16).toString(16);
  return out;
};

/**
 * game: {
 *   key            'police' | 'callbreak' | 'pool'
 *   title          as people know it
 *   seats          2 or 4
 *   botClient      true: the host's device works out computer moves (pool)
 *   options(raw)   the chosen options, cleaned
 *   create(options, random, round) -> match (plain JSON, may hold secrets; has `seq`)
 *   actor(match)   the seat that has to act, or null
 *   anyone(match, move)   true: every player may make this move ("next round")
 *   move(match, seat, move, random) -> { match, event } | { error, message }
 *   view(match, seats)    what somebody who plays `seats` may know
 *   bot(view, seat, level, random) -> move       (not for botClient games)
 *   auto(match) -> { after, move } | null        moves nobody has to make
 *   result(match) -> { winner, reason, scores } | null   winner: seat or null
 *   scores(match) -> a number for each seat
 *   load(saved) -> match | null    a saved match, checked
 *   barely(match)  2 seats: leaving now ends the game without a winner
 *   aimProblem(match, seat, aim)   pool: may this aim be shown to the others
 * }
 */
function createTableCore(options) {
  const {
    game,
    emit = () => {}, // (target, event, payload)
    hooks = {},
    random = Math.random,
    now = () => Date.now(),
    log = () => {},
  } = options;
  const timings = assign({}, DEFAULT_TIMINGS, options.timings || {});
  const newGameId = options.newGameId || (() => `${now().toString(36)}${randomHex(random, 8)}`);
  const count = game.seats;
  const games = new Map();
  const named = (event) => `${game.key}:${event}`;

  const send = (target, event, payload) => {
    try {
      emit(target, named(event), payload);
    } catch (_e) {}
  };
  const hook = (name, ...args) => {
    try {
      return hooks[name] ? hooks[name](...args) : undefined;
    } catch (error) {
      log("hook-error", { hook: name, message: error && error.message });
      return undefined;
    }
  };
  const room = (gameId) => `${game.key}_${gameId}`;
  const userRoom = (profileId) => `user_${profileId}`;

  const isOnline = (g, profileId) => {
    const sockets = g.presence.get(str(profileId));
    if (!sockets) return false;
    const cutoff = now() - timings.presenceTtlMs;
    for (const seen of sockets.values()) if (seen >= cutoff) return true;
    return false;
  };

  const seatIndexOf = (g, profileId) => {
    const pid = str(profileId);
    if (!pid) return -1;
    return g.seats.findIndex((seat) => seat.kind === "human" && str(seat.profileId) === pid);
  };
  const isMember = (g, profileId) => seatIndexOf(g, profileId) >= 0;
  const humanIds = (g) => g.seats.filter((seat) => seat.kind === "human").map((seat) => str(seat.profileId));

  /** Who plays a seat: a person their own, the host everyone on the same device and (pool) the computer. */
  const seatController = (g, index) => {
    const seat = g.seats[index];
    if (!seat || seat.kind === "open") return "";
    if (seat.kind === "human") return str(seat.profileId);
    if (seat.kind === "bot" && !game.botClient) return "";
    return g.hostId;
  };
  /** The seats whose secrets this person may see. */
  const seatsSeenBy = (g, profileId) => {
    const pid = str(profileId);
    const mine = [];
    g.seats.forEach((seat, index) => {
      const own = seat.kind === "human" && str(seat.profileId) === pid;
      const friend = seat.kind === "local" && g.hostId === pid;
      if (own || friend) mine.push(index);
    });
    return mine;
  };
  const seatOnline = (g, index) => {
    const seat = g.seats[index];
    if (!seat || seat.kind === "open") return false;
    if (seat.kind === "bot") return true;
    return isOnline(g, seat.kind === "human" ? seat.profileId : g.hostId);
  };

  const deriveMode = (g) => {
    if (g.seats.some((seat) => seat.kind === "local")) return "local";
    // One person and computers, wherever that person sits (the host may have left).
    if (g.seats.every((seat) => seat.kind === "human" || seat.kind === "bot") && humanIds(g).length === 1) return "computer";
    return "online";
  };

  const actorOf = (g) => (g.status === "playing" && g.match ? game.actor(g.match) : null);

  // ------------------------------------------------------------------ views

  const seatProfileId = (seat, index) => {
    if (seat.kind === "human") return str(seat.profileId);
    if (seat.kind === "bot") return `bot-${index}`;
    return null;
  };
  const scoresOf = (g) => (g.match ? game.scores(g.match) : []);

  const stateFor = (g, profileId) => {
    const mine = seatsSeenBy(g, profileId);
    const scores = scoresOf(g);
    return {
      game: game.key,
      gameId: g.gameId,
      epoch: g.epoch,
      version: g.version,
      serverTs: now(),
      hostId: g.hostId,
      mode: g.mode,
      status: g.status,
      round: g.round,
      options: clone(g.options),
      mySeat: seatIndexOf(g, profileId),
      mySeats: mine,
      turnSeat: actorOf(g),
      match: g.match && g.status !== "lobby" ? game.view(g.match, mine) : null,
      result: g.result,
      rematch: g.offers.rematch ? { seats: g.offers.rematch.seats.slice() } : null,
      wins: g.wins.slice(),
      players: g.seats.map((seat, index) => {
        const online = seatOnline(g, index);
        return {
          seat: index,
          kind: seat.kind,
          name: seat.name,
          avatar: seat.avatar || null,
          cover: seat.cover || null,
          profileId: seatProfileId(seat, index),
          level: seat.kind === "bot" ? levelOf(seat.level) : null,
          isHost: seat.kind === "human" && str(seat.profileId) === g.hostId,
          isBot: seat.kind === "bot",
          isLocal: seat.kind === "local",
          isOpen: seat.kind === "open",
          online,
          isOffline: (seat.kind === "human" || seat.kind === "local") && !online,
          invited: seat.invited
            ? { profileId: seat.invited.profileId, name: seat.invited.name, avatar: seat.invited.avatar || null }
            : null,
          score: scores[index] || 0,
        };
      }),
      paused: Boolean(g.paused),
      pausedBy: g.paused ? { profileId: g.paused.profileId, name: g.paused.name } : null,
      lastAction: g.lastAction,
      createdAt: g.createdAt,
    };
  };

  const listSeat = (g, seat, index, scores) => ({
    seat: index,
    kind: seat.kind,
    name: seat.name,
    avatar: seat.avatar || null,
    level: seat.kind === "bot" ? levelOf(seat.level) : null,
    profileId: seatProfileId(seat, index),
    online: g ? seatOnline(g, index) : seat.kind === "bot",
    score: scores[index] || 0,
  });

  const summaryOf = (g, profileId) => {
    const scores = scoresOf(g);
    return {
      gameId: g.gameId,
      status: g.status,
      mode: g.mode,
      hostId: g.hostId,
      isHost: str(profileId) === g.hostId,
      mySeat: seatIndexOf(g, profileId),
      paused: Boolean(g.paused),
      pausedBy: g.paused ? { profileId: g.paused.profileId, name: g.paused.name } : null,
      turnSeat: actorOf(g),
      options: clone(g.options),
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
      players: g.seats.map((seat, index) => listSeat(g, seat, index, scores)),
    };
  };

  // -------------------------------------------------------------- lifecycle

  const touch = (g, action) => {
    g.version += 1;
    g.updatedAt = now();
    if (action) {
      g.actionSeq += 1;
      g.lastAction = assign({ id: g.actionSeq, at: now() }, action);
    }
  };
  const broadcast = (g) => {
    if (g.removed) return;
    humanIds(g).forEach((pid) => send(userRoom(pid), "state", stateFor(g, pid)));
  };
  const commit = (g, action) => {
    touch(g, action);
    broadcast(g);
    hook("save", g);
  };

  const noOffers = () => ({ rematch: null });

  const blankGame = (gameId, hostId) => ({
    gameId,
    epoch: randomHex(random, 8),
    hostId,
    mode: "online",
    status: "lobby",
    round: 1,
    seats: [],
    options: game.options({}),
    match: null,
    movedAt: now(),
    aimAt: 0,
    result: null,
    offers: noOffers(),
    wins: new Array(count).fill(0),
    paused: null,
    version: 1,
    actionSeq: 0,
    lastAction: null,
    presence: new Map(),
    invites: new Map(),
    createdAt: now(),
    updatedAt: now(),
    removed: false,
  });

  // ---- saving: a game as one plain object, and back

  const toRecord = (g) => ({
    gameId: g.gameId,
    host: g.hostId,
    playerProfileIds: humanIds(g),
    ended: g.status === "ended",
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    data: {
      v: 1,
      status: g.status,
      round: g.round,
      seats: g.seats.map((seat) => ({
        kind: seat.kind,
        profileId: seat.kind === "human" ? str(seat.profileId) : null,
        name: seat.name,
        avatar: seat.avatar || null,
        cover: seat.cover || null,
        level: seat.level || null,
        invited: seat.invited || null,
      })),
      options: clone(g.options),
      match: g.match ? clone(g.match) : null,
      result: g.result,
      wins: g.wins.slice(),
      paused: g.paused,
      version: g.version,
    },
  });

  const newSeat = (kind, name) => ({ kind, profileId: null, name, avatar: null, cover: null, level: null, invited: null });

  const seatsFrom = (data, hostId) => {
    const saved = Array.isArray(data.seats) ? data.seats : [];
    const out = [];
    for (let index = 0; index < count; index += 1) {
      const seat = saved[index] || {};
      const kind = SEAT_KINDS.includes(seat.kind) ? seat.kind : index === 0 ? "human" : "open";
      out.push({
        kind,
        profileId: kind === "human" ? str(seat.profileId) || hostId : null,
        name: cleanText(seat.name) || (kind === "bot" ? "Computer" : "Player"),
        avatar: cleanUrl(seat.avatar) || null,
        cover: cleanUrl(seat.cover) || null,
        level: kind === "bot" ? levelOf(seat.level) : null,
        invited: kind === "open" && seat.invited && seat.invited.profileId ? assign({}, seat.invited) : null,
      });
    }
    return out;
  };

  const fromRecord = (row) => {
    const data = (row && row.data) || {};
    const g = blankGame(str(row.gameId), str(row.host));
    g.seats = seatsFrom(data, g.hostId);
    g.options = game.options(data.options || {});
    g.status = ["lobby", "playing", "ended"].includes(data.status) ? data.status : "lobby";
    g.round = Math.max(1, Math.trunc(Number(data.round)) || 1);
    if (g.status !== "lobby") {
      g.match = data.match ? game.load(clone(data.match)) : null;
      // A match that makes no sense is dealt again.
      if (!g.match) {
        g.match = game.create(g.options, random, g.round);
        g.status = "playing";
      }
    }
    g.result = g.status === "ended" ? data.result || null : null;
    const wins = Array.isArray(data.wins) ? data.wins : [];
    g.wins = g.wins.map((_w, index) => Number(wins[index]) || 0);
    if (data.paused && g.status === "playing") {
      g.paused = {
        profileId: str(data.paused.profileId),
        name: cleanText(data.paused.name) || "A player",
        at: Number(data.paused.at) || now(),
      };
    }
    g.mode = deriveMode(g);
    g.version = Math.max(0, Number(data.version) || 0) + 1;
    g.createdAt = Number(row.createdAt) || now();
    g.updatedAt = Number(row.updatedAt) || now();
    g.seats.forEach((seat) => {
      if (seat.invited) g.invites.set(str(seat.invited.profileId), inviteFor(g, seat.invited.profileId, false));
    });
    return g;
  };

  const restore = (row) => {
    const live = games.get(str(row && row.gameId));
    if (live) return live;
    const g = fromRecord(row);
    games.set(g.gameId, g);
    return g;
  };

  /** What "Your games" shows for a game that is only saved. */
  const savedSummary = (row, profileId) => {
    const data = (row && row.data) || {};
    const hostId = str(row.host);
    const seats = seatsFrom(data, hostId);
    const match = data.match ? game.load(clone(data.match)) : null;
    const scores = match ? game.scores(match) : [];
    const humans = seats.filter((s) => s.kind === "human").length;
    return {
      gameId: str(row.gameId),
      status: data.status || "lobby",
      mode: seats.some((s) => s.kind === "local")
        ? "local"
        : humans === 1 && seats.every((s) => s.kind === "human" || s.kind === "bot")
          ? "computer"
          : "online",
      hostId,
      isHost: str(profileId) === hostId,
      mySeat: seats.findIndex((s) => s.kind === "human" && str(s.profileId) === str(profileId)),
      paused: Boolean(data.paused),
      pausedBy: data.paused ? { profileId: str(data.paused.profileId), name: data.paused.name } : null,
      turnSeat: match && data.status === "playing" ? game.actor(match) : null,
      options: game.options(data.options || {}),
      createdAt: Number(row.createdAt) || 0,
      updatedAt: Number(row.updatedAt) || 0,
      players: seats.map((seat, index) => listSeat(null, seat, index, scores)),
    };
  };

  const removeGame = (g, reason) => {
    if (g.removed) return;
    g.removed = true;
    games.delete(g.gameId);
    const invited = [...g.invites.keys()];
    g.invites.clear();
    invited.forEach((pid) => {
      hook("invitesChanged", pid);
      hook("inviteCleared", pid, g.gameId);
    });
    const payload = { gameId: g.gameId, reason, serverTs: now() };
    send(room(g.gameId), "game:removed", payload);
    hook("removed", g);
  };

  // ------------------------------------------------------------------ play

  const startGame = (g, action) => {
    g.status = "playing";
    g.mode = deriveMode(g);
    g.match = game.create(g.options, random, g.round);
    g.movedAt = now();
    g.result = null;
    g.offers = noOffers();
    g.paused = null;
    commit(g, action || { type: "start" });
  };

  const finish = (g, result) => {
    g.status = "ended";
    g.paused = null;
    g.offers = noOffers();
    g.result = result;
    if (result.reason !== "aborted" && result.winner !== null && result.winner !== undefined) g.wins[result.winner] += 1;
  };

  /** A move that has been checked for who may make it. */
  const applyMove = (g, seat, move) => {
    const played = game.move(g.match, seat, move, random);
    if (played.error) return played;
    g.match = played.match;
    g.movedAt = now();
    const result = game.result(g.match);
    if (result) finish(g, result);
    commit(g, { type: "move", seat, event: played.event, end: g.result });
    return played;
  };

  // --------------------------------------------------------------- invites

  const hostSeat = (g) => g.seats.find((seat) => seat.kind === "human" && str(seat.profileId) === g.hostId) || {};

  const inviteFor = (g, profileId, reinvite, by) => {
    const from = by || hostSeat(g);
    return {
      type: `${game.key}_invite`,
      gameId: g.gameId,
      by: str(from.profileId) || g.hostId,
      from: str(from.profileId) || g.hostId,
      to: str(profileId),
      name: from.name || "A connect",
      avatar: from.avatar || null,
      cover: from.cover || null,
      reinvite: Boolean(reinvite),
      inviteId: `${g.gameId}:${profileId}:${now()}`,
      ts: now(),
    };
  };

  const sendInvite = (g, profileId, { reinvite = false, by = null } = {}) => {
    const pid = str(profileId);
    if (!isHumanId(pid)) return null;
    const invite = inviteFor(g, pid, reinvite, by);
    g.invites.set(pid, invite);
    send(userRoom(pid), "invite", assign({}, invite, { serverTs: now() }));
    hook("invitesChanged", pid);
    hook("inviteSent", invite);
    return invite;
  };

  const clearInvite = (g, profileId) => {
    const pid = str(profileId);
    const had = g.invites.delete(pid);
    let seatChanged = false;
    g.seats.forEach((seat, index) => {
      if (seat.invited && str(seat.invited.profileId) === pid) {
        seat.invited = null;
        seat.name = `Player ${index + 1}`;
        seatChanged = true;
      }
    });
    if (had) {
      hook("invitesChanged", pid);
      hook("inviteCleared", pid, g.gameId);
    }
    return had || seatChanged;
  };

  // --------------------------------------------------------------- presence

  const presenceChanged = (g) => {
    touch(g, null);
    broadcast(g);
  };

  const markPresent = (g, profileId, socketId) => {
    const pid = str(profileId);
    const sockets = g.presence.get(pid) || new Map();
    sockets.set(str(socketId) || "default", now());
    g.presence.set(pid, sockets);
  };

  const addPresence = (g, profileId, socketId) => {
    if (!isMember(g, profileId)) return;
    const wasOnline = isOnline(g, profileId);
    markPresent(g, profileId, socketId);
    if (!wasOnline) {
      // The computer does not move the moment somebody comes back.
      g.movedAt = now();
      presenceChanged(g);
    }
  };

  const removePresence = (g, profileId, socketId) => {
    const pid = str(profileId);
    const sockets = g.presence.get(pid);
    if (!sockets) return;
    const wasOnline = isOnline(g, pid);
    if (socketId) sockets.delete(str(socketId));
    else sockets.clear();
    if (sockets.size === 0) g.presence.delete(pid);
    if (wasOnline && !isOnline(g, pid)) presenceChanged(g);
  };

  /** Computer turns and waits that are over. Call every `timings.tickMs`. */
  const tick = () => {
    const t = now();
    games.forEach((g) => {
      if (g.status !== "playing" || g.paused) return;
      // Nobody is watching: the game waits.
      if (![...g.presence.keys()].some((pid) => isOnline(g, pid))) return;
      try {
        const wait = game.auto ? game.auto(g.match) : null;
        if (wait) {
          if (t - g.movedAt < (timings.autoMs === undefined ? wait.after : timings.autoMs)) return;
          applyMove(g, game.actor(g.match), wait.move);
          return;
        }
        if (game.botClient) return;
        const seat = game.actor(g.match);
        if (seat === null || !g.seats[seat] || g.seats[seat].kind !== "bot") return;
        if (t - g.movedAt < timings.botDelayMs) return;
        const move = game.bot(game.view(g.match, [seat]), seat, levelOf(g.seats[seat].level), random);
        const played = applyMove(g, seat, move);
        if (played.error) log("action-error", { action: "bot", message: played.error });
      } catch (error) {
        log("action-error", { action: "tick", message: error && error.message, stack: error && error.stack });
      }
    });
  };

  const sweep = ({ canEvict = () => false } = {}) => {
    const t = now();
    [...games.values()].forEach((g) => {
      let left = false;
      g.presence.forEach((sockets, pid) => {
        for (const [socketId, seen] of sockets) if (seen < t - timings.presenceTtlMs) sockets.delete(socketId);
        if (sockets.size === 0) {
          g.presence.delete(pid);
          left = true;
        }
      });
      if (left) presenceChanged(g);
      const quietFor = t - g.updatedAt;
      const limit = g.status === "ended" ? timings.endedEvictMs : timings.idleEvictMs;
      if (g.presence.size === 0 && quietFor > limit && canEvict(g)) games.delete(g.gameId);
    });
  };

  // ---------------------------------------------------------------- actions

  const identity = (ctx, profileId, fallback) => {
    const profile = (ctx && ctx.profiles && ctx.profiles.get(str(profileId))) || {};
    const other = fallback || {};
    return {
      name: cleanText(profile.fullName) || cleanText(other.fullName) || cleanText(other.name),
      avatar: cleanUrl(profile.profilePic) || cleanUrl(other.profilePic) || cleanUrl(other.avatar) || null,
      cover: cleanUrl(profile.coverPic) || cleanUrl(other.coverPic) || cleanUrl(other.cover) || null,
    };
  };

  const ok = (g, profileId, extra) => assign({ ok: true, gameId: g.gameId, state: stateFor(g, profileId) }, extra || {});

  const player = (g, profileId, { running = true, unpaused = true } = {}) => {
    const seat = seatIndexOf(g, profileId);
    if (seat < 0) return { error: fail("not_member", "You're not in this game.") };
    if (running && g.status !== "playing") return { error: fail("not_playing", "The game isn't running.") };
    if (running && unpaused && g.paused) return { error: fail("paused", "The game is paused.") };
    return { seat };
  };

  const computerSeat = (level) =>
    assign(newSeat("bot", `Computer (${LEVEL_NAMES[levelOf(level)]})`), { level: levelOf(level) });

  const openSeatFor = (g, pid) => {
    const kept = g.seats.findIndex((s) => s.kind === "open" && s.invited && str(s.invited.profileId) === pid);
    return kept >= 0 ? kept : g.seats.findIndex((s) => s.kind === "open" && !s.invited);
  };
  const hasOpenSeat = (g) => g.seats.some((seat) => seat.kind === "open");

  /** A person's seat goes to the computer; the game goes on for the others. */
  const handOver = (g, index, level) => {
    const gone = str(g.seats[index].profileId);
    clearInvite(g, gone);
    g.presence.delete(gone);
    send(userRoom(gone), "seat:replaced", { gameId: g.gameId, seat: index, serverTs: now() });
    g.seats[index] = computerSeat(level);
    if (g.hostId === gone) g.hostId = humanIds(g)[0];
    g.mode = deriveMode(g);
    g.offers = noOffers();
    g.movedAt = now();
  };

  const actions = {
    /**
     * seats: what sits beside the host, one entry for each other seat:
     *   { kind: 'bot', level } | { kind: 'local', name, avatar } | { kind: 'invite', profileId } | { kind: 'open' }
     * options: the game's own (rounds ...). Players on this device and invited people don't mix.
     */
    create(profileId, payload, ctx) {
      const pid = str(profileId);
      if (!isHumanId(pid)) return fail("auth", "Sign in to play.");
      const gameId = str(payload.gameId) || newGameId();
      if (games.has(gameId)) return fail("exists", "Game already exists.");
      let open = 0;
      games.forEach((g) => {
        if (g.hostId === pid && g.status !== "ended") open += 1;
      });
      if (open >= MAX_OPEN_GAMES_PER_HOST) {
        return fail("too_many_games", "You have too many open games. Finish or delete some first.");
      }
      const want = Array.isArray(payload.seats) ? payload.seats : [];
      const kinds = [];
      for (let i = 0; i < count - 1; i += 1) kinds.push((want[i] && want[i].kind) || "open");
      if (kinds.includes("local") && kinds.some((kind) => kind === "open" || kind === "invite")) {
        return fail("bad_request", "Friends on this device and invited friends can't share a game.");
      }
      const g = blankGame(gameId, pid);
      g.options = game.options(payload.options || {});
      const me = identity(ctx, pid, payload.host);
      g.seats.push(assign(newSeat("human", me.name || "Player 1"), { profileId: pid, avatar: me.avatar, cover: me.cover }));
      const invited = [];
      for (let i = 0; i < count - 1; i += 1) {
        const spec = want[i] || {};
        const index = i + 1;
        let seat = newSeat("open", `Player ${index + 1}`);
        if (spec.kind === "bot") {
          seat = computerSeat(spec.level);
        } else if (spec.kind === "local") {
          seat = assign(newSeat("local", cleanText(spec.name, 40) || `Player ${index + 1}`), {
            avatar: cleanUrl(spec.avatar) || null,
          });
        } else if (spec.kind === "invite") {
          const target = str(spec.profileId);
          if (!isHumanId(target) || target === pid || invited.includes(target)) {
            return fail("bad_request", "Pick a connect to invite.");
          }
          const who = identity(ctx, target, spec);
          seat.invited = { profileId: target, name: who.name || "Invited player", avatar: who.avatar, cover: who.cover };
          seat.name = seat.invited.name;
          invited.push(target);
        }
        g.seats.push(seat);
      }
      g.mode = deriveMode(g);
      games.set(gameId, g);
      markPresent(g, pid, ctx.socketId);
      if (hasOpenSeat(g)) {
        invited.forEach((target) => sendInvite(g, target));
        commit(g, { type: "create", seat: 0 });
      } else {
        startGame(g);
      }
      return ok(g, pid, { seat: 0 });
    },

    join(profileId, payload, ctx, g) {
      const pid = str(profileId);
      if (isMember(g, pid)) {
        addPresence(g, pid, ctx.socketId);
        if (g.invites.has(pid)) clearInvite(g, pid);
      }
      const seat = seatIndexOf(g, pid);
      const invite = g.invites.get(pid) || null;
      const openSeat = g.status === "lobby" && openSeatFor(g, pid) >= 0;
      return ok(g, pid, { seat, invite, canJoin: seat < 0 && (Boolean(invite) || openSeat) });
    },

    accept(profileId, payload, ctx, g) {
      const pid = str(profileId);
      if (!isHumanId(pid)) return fail("auth", "Sign in to play.");
      if (isMember(g, pid)) {
        clearInvite(g, pid);
        addPresence(g, pid, ctx.socketId);
        return ok(g, pid, { seat: seatIndexOf(g, pid) });
      }
      if (g.status !== "lobby" || !hasOpenSeat(g)) {
        clearInvite(g, pid);
        return fail("started", "This game has already started.");
      }
      if (g.mode === "local") return fail("full", "This game is played on one device.");
      const index = openSeatFor(g, pid);
      if (index < 0) return fail("full", "The free seats are kept for other people.");
      const invited = g.seats[index].invited || {};
      const who = identity(ctx, pid, payload.connect);
      clearInvite(g, pid);
      g.seats[index] = assign(newSeat("human", who.name || invited.name || "Player"), {
        profileId: pid,
        avatar: who.avatar || invited.avatar || null,
        cover: who.cover || invited.cover || null,
      });
      g.mode = deriveMode(g);
      markPresent(g, pid, ctx.socketId);
      if (hasOpenSeat(g)) commit(g, { type: "joined", seat: index });
      else startGame(g, { type: "start", joined: index });
      return ok(g, pid, { seat: index });
    },

    decline(profileId, payload, ctx, g) {
      const had = clearInvite(g, profileId);
      if (had) commit(g, { type: "declined", profileId: str(profileId) });
      return { ok: true, gameId: g.gameId };
    },

    invite(profileId, payload, ctx, g) {
      const pid = str(profileId);
      const target = str(payload.to);
      if (pid !== g.hostId) return fail("host_only", "Only the host can invite players.");
      if (!isHumanId(target) || target === pid) return fail("bad_request", "Pick a connect to invite.");
      const seated = seatIndexOf(g, target);
      if (seated >= 0) {
        if (isOnline(g, target)) return fail("already_joined", "That player is already in the game.");
        sendInvite(g, target, { reinvite: true });
        return ok(g, pid, { seat: seated });
      }
      if (g.status !== "lobby" || g.mode === "local") return fail("started", "You can only invite before the game starts.");
      let index = g.seats.findIndex((s) => s.kind === "open" && s.invited && str(s.invited.profileId) === target);
      const again = index >= 0;
      const asked = Math.trunc(Number(payload.seat));
      if (index < 0 && g.seats[asked] && g.seats[asked].kind === "open") index = asked;
      if (index < 0) index = g.seats.findIndex((s) => s.kind === "open" && !s.invited);
      if (index < 0) index = g.seats.findIndex((s) => s.kind === "open");
      if (index < 0) return fail("full", "There is no free seat.");
      const previous = g.seats[index].invited && str(g.seats[index].invited.profileId);
      if (previous && previous !== target) clearInvite(g, previous);
      const who = identity(ctx, target, payload.connect);
      g.seats[index].invited = { profileId: target, name: who.name || "Invited player", avatar: who.avatar, cover: who.cover };
      g.seats[index].name = g.seats[index].invited.name;
      sendInvite(g, target, { reinvite: again });
      commit(g, { type: "invited", seat: index, profileId: target });
      return ok(g, pid, { seat: index });
    },

    /** Nudges players who are away, or repeats invitations nobody answered. */
    reinvite(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      let sent = 0;
      g.seats.forEach((other, index) => {
        if (index === seat) return;
        const target =
          other.kind === "human" && !isOnline(g, other.profileId)
            ? other.profileId
            : other.kind === "open" && other.invited
              ? other.invited.profileId
              : null;
        if (target && sendInvite(g, target, { reinvite: true, by: g.seats[seat] })) sent += 1;
      });
      return ok(g, profileId, { sent });
    },

    /** Host, in the waiting room: the computer takes the free seats. */
    start(profileId, payload, ctx, g) {
      if (str(profileId) !== g.hostId) return fail("host_only", "Only the host can start the game.");
      if (g.status !== "lobby") return ok(g, profileId);
      g.seats.forEach((seat, index) => {
        if (seat.kind !== "open") return;
        if (seat.invited) clearInvite(g, seat.invited.profileId);
        g.seats[index] = computerSeat(payload.level);
      });
      startGame(g);
      return ok(g, profileId);
    },

    /** { seq, ...the game's own }: `seq` is the match the player saw, so a double tap changes nothing. */
    move(profileId, payload, ctx, g) {
      const pid = str(profileId);
      const { seat: own, error } = player(g, pid);
      if (error) return error;
      if (payload.seq != null && Number(payload.seq) !== g.match.seq) {
        return assign(fail("stale", "The game has moved on."), { state: stateFor(g, pid) });
      }
      const move = payload.move && typeof payload.move === "object" ? payload.move : {};
      let seat = own;
      if (!(game.anyone && game.anyone(g.match, move))) {
        seat = game.actor(g.match);
        if (seat === null || seatController(g, seat) !== pid) return fail("not_your_turn", "It's not your turn.");
      }
      const played = applyMove(g, seat, move);
      if (played.error) return assign(fail(played.error, played.message), { state: stateFor(g, pid) });
      return ok(g, pid);
    },

    /** Pool: where a player is aiming, shown to the others. Not saved. */
    aim(profileId, payload, ctx, g) {
      const { error } = player(g, profileId);
      if (error) return error;
      if (!game.aimProblem) return fail("unknown_action");
      const seat = game.actor(g.match);
      if (seat === null || seatController(g, seat) !== str(profileId)) return fail("not_your_turn");
      if (now() - g.aimAt < timings.aimMs) return { ok: true, gameId: g.gameId };
      const aim = game.aimProblem(g.match, seat, payload.aim);
      if (!aim) return fail("bad_request");
      g.aimAt = now();
      send(room(g.gameId), "aim", { gameId: g.gameId, seat, seq: g.match.seq, aim });
      return { ok: true, gameId: g.gameId };
    },

    resign(profileId, payload, ctx, g) {
      if (count !== 2) return fail("unsupported", "Leave the game instead.");
      const { seat, error } = player(g, profileId, { unpaused: false });
      if (error) return error;
      const actor = game.actor(g.match);
      const loser = g.mode === "local" && actor !== null ? actor : seat;
      finish(g, { winner: 1 - loser, reason: "resigned", scores: game.scores(g.match) });
      commit(g, { type: "end", seat: loser, end: g.result });
      return ok(g, profileId);
    },

    answer(profileId, payload, ctx, g) {
      if (str(payload.what) !== "rematch") return fail("bad_request");
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      const asked = g.offers.rematch;
      if (!asked) return ok(g, profileId);
      if (payload.yes) return actions.rematch(profileId, payload, ctx, g);
      g.offers.rematch = null;
      humanIds(g).forEach((pid) => clearInvite(g, pid));
      commit(g, { type: asked.seats.includes(seat) ? "rematch_withdrawn" : "rematch_declined", seat });
      return ok(g, profileId);
    },

    /** Another game with the same players. Every person at the table has to want it. */
    rematch(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      if (g.status !== "ended") return fail("not_ended", "Finish this game first.");
      const wanted = g.offers.rematch ? g.offers.rematch.seats.slice() : [];
      if (!wanted.includes(seat)) wanted.push(seat);
      const missing = g.seats
        .map((s, index) => index)
        .filter((index) => g.seats[index].kind === "human" && !wanted.includes(index));
      if (missing.length) {
        const first = !g.offers.rematch;
        if (!first && g.offers.rematch.seats.includes(seat)) return ok(g, profileId);
        g.offers.rematch = { seats: wanted, at: now() };
        clearInvite(g, str(profileId));
        commit(g, { type: "rematch_offer", seat });
        missing.forEach((index) => {
          const pid = str(g.seats[index].profileId);
          if (!isOnline(g, pid)) sendInvite(g, pid, { reinvite: true, by: g.seats[seat] });
        });
        return ok(g, profileId);
      }
      humanIds(g).forEach((pid) => clearInvite(g, pid));
      g.round += 1;
      startGame(g, { type: "start", rematch: true });
      return ok(g, profileId);
    },

    /** Start over, when no other person is affected. */
    restart(profileId, payload, ctx, g) {
      const { error } = player(g, profileId, { running: false });
      if (error) return error;
      if (g.status === "lobby") return fail("not_playing", "The game hasn't started.");
      if (humanIds(g).length > 1) return fail("unsupported", "Ask for a rematch instead.");
      startGame(g, { type: "start", restart: true });
      return ok(g, profileId);
    },

    pause(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { unpaused: false });
      if (error) return error;
      if (!g.paused) {
        g.paused = { profileId: str(profileId), name: g.seats[seat].name || "A player", at: now() };
        commit(g, { type: "pause", seat });
      }
      return ok(g, profileId);
    },

    resume(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      if (g.paused) {
        g.paused = null;
        g.movedAt = now();
        commit(g, { type: "resume", seat });
      }
      return ok(g, profileId);
    },

    /** The computer takes over for a player who went away. { playerIndex?, level? } */
    replaceBot(profileId, payload, ctx, g) {
      if (g.status === "lobby") return actions.start(profileId, payload, ctx, g);
      const { seat, error } = player(g, profileId, { unpaused: false });
      if (error) return error;
      let index = payload.playerIndex == null ? -1 : Math.trunc(Number(payload.playerIndex));
      if (!g.seats[index]) {
        index = g.seats.findIndex((s, i) => i !== seat && s.kind === "human" && !isOnline(g, s.profileId));
      }
      const other = g.seats[index];
      if (!other) return ok(g, profileId);
      if (other.kind === "bot") return ok(g, profileId);
      if (other.kind !== "human" || index === seat) return fail("bad_request", "That player is here with you.");
      if (isOnline(g, other.profileId)) return fail("still_here", `${other.name} is still playing.`);
      handOver(g, index, payload.level);
      commit(g, { type: "replaced", seat: index });
      return ok(g, profileId);
    },

    updateSeat(profileId, payload, ctx, g) {
      if (str(profileId) !== g.hostId) return fail("host_only", "Only the host can change players.");
      const index = Number(payload.playerIndex);
      const seat = g.seats[index];
      if (!seat || (seat.kind !== "bot" && seat.kind !== "local")) {
        return fail("bad_request", "Only computer and same-device players can be changed.");
      }
      if (seat.kind === "bot" && LEVELS.includes(payload.level) && payload.level !== seat.level) {
        const renamed = seat.name !== `Computer (${LEVEL_NAMES[levelOf(seat.level)]})`;
        seat.level = payload.level;
        if (!renamed) seat.name = `Computer (${LEVEL_NAMES[seat.level]})`;
      }
      if (typeof payload.name === "string" && cleanText(payload.name)) seat.name = cleanText(payload.name, 40);
      if (payload.avatar !== undefined) seat.avatar = cleanUrl(payload.avatar) || null;
      commit(g, { type: "seat", seat: index });
      return ok(g, profileId);
    },

    leave(profileId, payload, ctx, g) {
      const pid = str(profileId);
      const seat = seatIndexOf(g, pid);
      const done = { ok: true, gameId: g.gameId };
      if (seat < 0) {
        if (clearInvite(g, pid)) commit(g, { type: "declined", profileId: pid });
        return done;
      }
      const others = humanIds(g).filter((id) => id !== pid);
      // Alone with the computer or friends on this device, or a host who closes the waiting room.
      if (!others.length || (g.status === "lobby" && g.hostId === pid)) {
        removeGame(g, "host_left");
        return assign(done, { removed: true });
      }
      g.presence.delete(pid);
      if (g.status === "lobby") {
        g.seats[seat] = newSeat("open", `Player ${seat + 1}`);
        commit(g, { type: "left", seat });
        return done;
      }
      if (g.status === "playing" && count === 2) {
        const barely = game.barely ? game.barely(g.match) : false;
        finish(g, { winner: barely ? null : 1 - seat, reason: barely ? "aborted" : "left", scores: game.scores(g.match) });
        commit(g, { type: "end", seat, end: g.result });
        return done;
      }
      if (g.status === "playing") {
        handOver(g, seat, "medium");
        commit(g, { type: "replaced", seat });
        return done;
      }
      // The game is over: the others keep the result, without this player.
      handOver(g, seat, "medium");
      commit(g, { type: "left", seat });
      return done;
    },

    state(profileId, payload, ctx, g) {
      return ok(g, profileId, { seat: seatIndexOf(g, profileId) });
    },

    presence(profileId, payload, ctx, g) {
      addPresence(g, profileId, ctx.socketId);
      return { ok: true, gameId: g.gameId, version: g.version };
    },

    away(profileId, payload, ctx, g) {
      removePresence(g, profileId, ctx.socketId);
      return { ok: true, gameId: g.gameId };
    },

    games(profileId) {
      const pid = str(profileId);
      const list = [...games.values()]
        .filter((g) => g.status !== "ended" && isMember(g, pid))
        .map((g) => summaryOf(g, pid));
      return { ok: true, games: list };
    },

    invites(profileId) {
      const pid = str(profileId);
      const list = [];
      games.forEach((g) => {
        const invite = g.invites.get(pid);
        if (invite) list.push(invite);
      });
      return { ok: true, invites: list.sort((a, b) => b.ts - a.ts) };
    },
  };

  const NO_GAME = new Set(["create", "games", "invites"]);

  /** One request from a player. Always answers; never throws. */
  const handle = (action, profileId, payload = {}, ctx = {}) => {
    const run = Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null;
    if (!run) return fail("unknown_action");
    try {
      const body = payload || {};
      if (NO_GAME.has(action)) return run(profileId, body, ctx || {});
      const g = games.get(str(body.gameId));
      if (!g) return fail("not_found", "This game no longer exists.");
      // A state holds secrets: only players and the invited may ask for one.
      const pid = str(profileId);
      const known = isMember(g, pid) || g.invites.has(pid) || (g.status === "lobby" && openSeatFor(g, pid) >= 0);
      if (!known && action !== "decline") return fail("not_member", "You're not in this game.");
      return run(profileId, body, ctx || {}, g);
    } catch (error) {
      log("action-error", { action, message: error && error.message, stack: error && error.stack });
      return fail("server_error", "Something went wrong. Try again.");
    }
  };

  /** The game as someone looking for a nearby one sees it. */
  const describe = (gameId, profileId) => {
    const g = games.get(str(gameId));
    if (!g) return null;
    const host = hostSeat(g);
    return {
      gameId: g.gameId,
      status: g.status,
      playerCount: count,
      joined: g.seats.filter((seat) => seat.kind !== "open").length,
      open: g.seats.filter((seat) => seat.kind === "open").length,
      hostName: host.name || "Player",
      hostAvatar: /^https?:/.test(host.avatar || "") ? host.avatar : null,
      options: clone(g.options),
      member: isMember(g, profileId),
      players: g.seats.map((seat) => ({ kind: seat.kind, name: seat.name })),
    };
  };

  const shutdown = (reason = "host_left") => {
    [...games.values()].forEach((g) => removeGame(g, reason));
  };

  return {
    game,
    handle,
    has: (gameId) => games.has(str(gameId)),
    restore,
    toRecord,
    savedSummary,
    describe,
    tick,
    sweep,
    shutdown,
    newGameId,
    timings,
    games,
  };
}

module.exports = { createTableCore, DEFAULT_TIMINGS, LEVELS };
