// The carrom game host: owns the games, plays every shot out, and says who may
// do what. Clients only send intents (shoot, pause, ...) and show the state
// they receive. The same shape as chess (../chess/core.js).
//
// This file is plain JavaScript without anything from Node on purpose. The
// same file runs in two places, and has to stay identical in both:
//   server/sockets/carrom/core.js             online games (saved by ./host.js)
//   expo-connect-app/src/lib/carrom/core.js   nearby games, hosted on a phone
// The caller hands in a way to send events, and the hooks for saving and
// invitations. How pieces move is in ./physics.js, the rules are in ./rules.js.
//
// Each game is broadcast to the room `carrom_<gameId>` as `carrom:state`. A
// state carries a `version` (strictly increasing within an `epoch`) and the
// `lastAction` that produced it. For a shot that action holds the shot itself
// and the board before it: every device plays the same physics, so it can show
// the whole shot from those few numbers and ends on the same board.
// A game loaded from the database gets a new epoch, which tells clients to
// take its state as it is.
//
// Computer seats: the player's own device works out the computer's shot and
// sends it like any other, so a busy server never has to think.
"use strict";

const { PIECE_COUNT, SIZE, returnSpot, shotProblem } = require("./physics");
const { QUEEN, VARIANTS, copyTable, leftOf, newTable, playShot, scoreOf } = require("./rules");

const DEFAULT_TIMINGS = {
  presenceTtlMs: 15000, // clients say "still here" every few seconds on the board
  sweepMs: 2000,
  idleEvictMs: 15 * 60 * 1000, // nobody on the board: drop from memory (it is saved)
  endedEvictMs: 10 * 60 * 1000,
  aimMs: 70, // an aim is passed on at most this often
};

const SEAT_KINDS = ["human", "bot", "local", "open"];
const LEVELS = ["easy", "medium", "hard"];
const LEVEL_NAMES = { easy: "Easy", medium: "Medium", hard: "Hard" };
const MAX_OPEN_GAMES_PER_HOST = 30;
const MAX_SHOTS = 800; // far beyond any real game: both keep missing

const str = (value) => (value == null ? "" : String(value));
const cleanText = (value, max = 80) => (typeof value === "string" ? value.trim().slice(0, max) : "");
// Room for a small photo picked on the device (a data: URL), not for a big one.
const cleanUrl = (value) => (typeof value === "string" && value.length <= 16384 ? value.trim() : "");
const isHumanId = (value) => {
  const id = str(value);
  return Boolean(id) && id !== "local" && id !== "null" && id !== "undefined" && !id.startsWith("bot-");
};
const levelOf = (value, fallback = "medium") => (LEVELS.includes(value) ? value : fallback);
const otherColor = (color) => (color === "w" ? "b" : "w");
const colorName = (color) => (color === "w" ? "White" : "Black");
const fail = (error, message) => ({ ok: false, error, message: message || error });

const SHOT_PROBLEMS = {
  bad_place: "The striker has to stand on your line.",
  blocked: "A piece is in the way there. Move the striker.",
  backwards: "Shoot away from your side of the board.",
  other: "That shot isn't allowed.",
};

const randomHex = (random, length) => {
  let out = "";
  while (out.length < length) out += Math.floor(random() * 16).toString(16);
  return out;
};

function createCarromCore(options) {
  const {
    emit = () => {}, // (target, event, payload); targets: carrom_<gameId>, user_<profileId>
    hooks = {},
    random = Math.random,
    now = () => Date.now(),
    log = () => {},
  } = options;
  const timings = { ...DEFAULT_TIMINGS, ...(options.timings || {}) };
  const newGameId = options.newGameId || (() => `${now().toString(36)}${randomHex(random, 8)}`);

  const games = new Map(); // gameId -> game

  // ---------------------------------------------------------------- helpers

  const send = (target, event, payload) => {
    try {
      emit(target, event, payload);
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
  const room = (gameId) => `carrom_${gameId}`;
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

  /** Who plays a seat: a person their own, the host a friend on the same phone, the one person left the computer. */
  const seatController = (g, index) => {
    const seat = g.seats[index];
    if (!seat || seat.kind === "open") return "";
    if (seat.kind === "human") return str(seat.profileId);
    return g.hostId;
  };
  const seatOnline = (g, index) => {
    const seat = g.seats[index];
    if (!seat || seat.kind === "open") return false;
    if (seat.kind === "bot") return true;
    return isOnline(g, seatController(g, index));
  };

  const colorsOf = (g) => [g.seats[0].color, g.seats[1].color];
  const turnSeat = (g) => g.table.turn;
  const hasTwoPeople = (g) => g.seats.every((seat) => seat.kind === "human");

  const deriveMode = (g) => {
    if (g.seats.some((seat, index) => index > 0 && seat.kind === "local")) return "local";
    if (g.seats.some((seat) => seat.kind === "bot")) return "computer";
    return "online";
  };

  // ------------------------------------------------------------ public view

  const seatProfileId = (seat, index) => {
    if (seat.kind === "human") return str(seat.profileId);
    if (seat.kind === "bot") return `bot-${index}`;
    return null;
  };

  const publicTable = (table) => {
    const { pieces, got, queen, shots } = copyTable(table);
    return { pieces, got, queen, shots };
  };
  const tallyOf = (table, seat) => ({
    score: scoreOf(table, seat),
    left: table.variant === "classic" ? leftOf(table, table.colors[seat]) : null,
  });

  const publicState = (g) => ({
    gameId: g.gameId,
    epoch: g.epoch,
    version: g.version,
    serverTs: now(),
    hostId: g.hostId,
    mode: g.mode,
    status: g.status,
    round: g.round,
    gameStarted: g.status !== "lobby",
    gameEnded: g.status === "ended",
    variant: g.variant,
    ...publicTable(g.table), // pieces, got, queen, shots
    turnSeat: turnSeat(g),
    result: g.result,
    rematch: g.offers.rematch,
    score: { wins: [...g.score.wins], draws: g.score.draws },
    players: g.seats.map((seat, index) => {
      const online = seatOnline(g, index);
      return {
        id: index,
        seat: index,
        kind: seat.kind,
        color: seat.color,
        colorName: colorName(seat.color),
        ...tallyOf(g.table, index), // score, left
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
      };
    }),
    paused: Boolean(g.paused),
    pausedAt: g.paused ? g.paused.at : null,
    pausedBy: g.paused ? { profileId: g.paused.profileId, name: g.paused.name } : null,
    lastAction: g.lastAction,
    createdAt: g.createdAt,
  });

  const summaryOf = (g, profileId) => {
    return {
      gameId: g.gameId,
      status: g.status,
      mode: g.mode,
      hostId: g.hostId,
      isHost: str(profileId) === g.hostId,
      mySeat: seatIndexOf(g, profileId),
      paused: Boolean(g.paused),
      pausedBy: g.paused ? { profileId: g.paused.profileId, name: g.paused.name } : null,
      turnSeat: turnSeat(g),
      variant: g.variant,
      shots: g.table.shots,
      pieces: publicTable(g.table).pieces,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
      players: g.seats.map((seat, index) => ({
        seat: index,
        kind: seat.kind,
        color: seat.color,
        ...tallyOf(g.table, index),
        name: seat.name,
        avatar: seat.avatar || null,
        level: seat.kind === "bot" ? levelOf(seat.level) : null,
        profileId: seatProfileId(seat, index),
        online: seatOnline(g, index),
      })),
    };
  };

  // -------------------------------------------------------------- lifecycle

  const touch = (g, action) => {
    g.version += 1;
    g.updatedAt = now();
    if (action) {
      g.actionSeq += 1;
      g.lastAction = { id: g.actionSeq, at: now(), ...action };
    }
  };
  const broadcast = (g) => {
    if (!g.removed) send(room(g.gameId), "carrom:state", publicState(g));
  };
  const commit = (g, action) => {
    touch(g, action);
    broadcast(g);
    hook("save", g);
  };

  const noOffers = () => ({ rematch: null });

  const blankGame = ({ gameId, hostId }) => ({
    gameId,
    epoch: randomHex(random, 8),
    hostId,
    mode: "online",
    status: "lobby",
    round: 1,
    seats: [],
    variant: "classic",
    table: newTable("classic", ["w", "b"]),
    aimAt: 0,
    result: null,
    offers: noOffers(),
    score: { wins: [0, 0], draws: 0 },
    paused: null,
    version: 1,
    actionSeq: 0,
    lastAction: null,
    presence: new Map(), // profileId -> Map<socketId, lastSeen>
    invites: new Map(), // profileId -> invite
    createdAt: now(),
    updatedAt: now(),
    removed: false,
  });

  // ---- saving: a game as one plain object, and back

  const toRecord = (g) => ({
    gameId: g.gameId,
    host: g.hostId,
    playerProfileIds: g.seats.filter((seat) => seat.kind === "human").map((seat) => str(seat.profileId)),
    ended: g.status === "ended",
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    data: {
      v: 1,
      status: g.status,
      round: g.round,
      seats: g.seats.map((seat) => ({
        kind: seat.kind,
        color: seat.color,
        profileId: seat.kind === "human" ? str(seat.profileId) : null,
        name: seat.name,
        avatar: seat.avatar || null,
        cover: seat.cover || null,
        level: seat.level || null,
        invited: seat.invited || null,
      })),
      variant: g.variant,
      table: copyTable(g.table),
      result: g.result,
      score: g.score,
      paused: g.paused,
      version: g.version,
    },
  });

  const isSpot = (spot) =>
    Array.isArray(spot) && spot.length === 2 && spot.every((n) => Number.isFinite(n) && n >= 0 && n <= SIZE);

  /** The board of a saved game; a new one when what was saved makes no sense. */
  const tableFrom = (data, colors) => {
    const fresh = newTable(data && data.variant, colors);
    const saved = data && data.table;
    if (!saved || !Array.isArray(saved.pieces) || saved.pieces.length !== PIECE_COUNT) return fresh;
    if (!saved.pieces.every((spot) => spot === null || isSpot(spot))) return fresh;
    const pieces = saved.pieces.map((spot) => (spot ? [...spot] : null));
    const was = saved.queen || {};
    const down = (was.at === "held" || was.at === "covered") && (was.seat === 0 || was.seat === 1) && !pieces[QUEEN];
    // A queen that is nowhere could never be covered: nobody could finish.
    if (!down && !pieces[QUEEN]) pieces[QUEEN] = returnSpot(pieces);
    const queen = down ? { at: was.at, seat: was.seat } : { at: "board", seat: null };
    const lists = Array.isArray(saved.got) ? saved.got : [];
    const seen = new Set();
    const got = [0, 1].map((seat) =>
      (Array.isArray(lists[seat]) ? lists[seat] : []).filter((id) => {
        if (!Number.isInteger(id) || id < 0 || id >= PIECE_COUNT || pieces[id] || seen.has(id)) return false;
        if (id === QUEEN && (queen.at !== "covered" || queen.seat !== seat)) return false;
        seen.add(id);
        return true;
      }),
    );
    return {
      ...fresh,
      pieces,
      got,
      queen,
      turn: saved.turn === 1 ? 1 : 0,
      shots: Math.max(0, Math.trunc(Number(saved.shots)) || 0),
    };
  };

  /** What "Your games" shows for a game that is only in the database. */
  const savedSummary = (row, profileId) => {
    const data = (row && row.data) || {};
    const seats = (Array.isArray(data.seats) ? data.seats : []).filter(Boolean);
    const table = tableFrom(data, seats.map((s) => s.color));
    return {
      gameId: str(row.gameId),
      status: data.status || "lobby",
      mode: seats[1] && seats[1].kind === "local" ? "local" : seats.some((s) => s.kind === "bot") ? "computer" : "online",
      hostId: str(row.host),
      isHost: str(profileId) === str(row.host),
      mySeat: seats.findIndex((s) => s.kind === "human" && str(s.profileId) === str(profileId)),
      paused: Boolean(data.paused),
      pausedBy: data.paused ? { profileId: str(data.paused.profileId), name: data.paused.name } : null,
      variant: table.variant,
      turnSeat: table.turn,
      shots: table.shots,
      pieces: table.pieces,
      createdAt: Number(row.createdAt) || 0,
      updatedAt: Number(row.updatedAt) || 0,
      players: seats.map((s, index) => ({
        seat: index,
        kind: s.kind,
        color: s.color,
        ...tallyOf(table, index),
        name: s.name,
        avatar: s.avatar || null,
        level: s.level || null,
        profileId: seatProfileId(s, index),
        online: s.kind === "bot",
      })),
    };
  };

  const fromRecord = (row) => {
    const data = (row && row.data) || {};
    const g = blankGame({ gameId: str(row.gameId), hostId: str(row.host) });
    const saved = Array.isArray(data.seats) ? data.seats : [];
    for (let index = 0; index < 2; index += 1) {
      const seat = saved[index] || {};
      const kind = SEAT_KINDS.includes(seat.kind) ? seat.kind : index === 0 ? "human" : "open";
      g.seats[index] = {
        kind,
        color: seat.color === "b" ? "b" : "w",
        profileId: kind === "human" ? str(seat.profileId) || g.hostId : null,
        name: cleanText(seat.name) || (kind === "bot" ? "Computer" : "Player"),
        avatar: cleanUrl(seat.avatar) || null,
        cover: cleanUrl(seat.cover) || null,
        level: kind === "bot" ? levelOf(seat.level) : null,
        invited: kind === "open" && seat.invited && seat.invited.profileId ? { ...seat.invited } : null,
      };
    }
    if (g.seats[0].color === g.seats[1].color) g.seats[1].color = otherColor(g.seats[0].color);
    g.table = tableFrom(data, colorsOf(g));
    g.variant = g.table.variant;
    g.status = ["lobby", "playing", "ended"].includes(data.status) ? data.status : "lobby";
    g.result = g.status === "ended" ? data.result || null : null;
    g.round = Math.max(1, Number(data.round) || 1);
    const wins = (data.score && data.score.wins) || [];
    g.score = {
      wins: [Number(wins[0]) || 0, Number(wins[1]) || 0],
      draws: Number(data.score && data.score.draws) || 0,
    };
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
    // Open invitations survive a restart too.
    g.seats.forEach((seat) => {
      if (seat.invited) g.invites.set(str(seat.invited.profileId), inviteFor(g, seat.invited.profileId, false));
    });
    return g;
  };

  /** Puts a saved game back in play (its players are away until their clients say hello). */
  const restore = (row) => {
    const live = games.get(str(row && row.gameId));
    if (live) return live;
    const g = fromRecord(row);
    games.set(g.gameId, g);
    return g;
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
    send(room(g.gameId), "carrom:game:removed", { gameId: g.gameId, reason, serverTs: now() });
    hook("removed", g);
  };

  // ----------------------------------------------------------------- carrom

  const startGame = (g, action) => {
    g.status = "playing";
    g.mode = deriveMode(g);
    g.table = newTable(g.variant, colorsOf(g));
    g.result = null;
    g.offers = noOffers();
    g.paused = null;
    commit(g, action || { type: "start" });
  };

  /** winner: a seat, or null when nobody won. */
  const finish = (g, { winner, reason, points }) => {
    const seat = winner === 0 || winner === 1 ? winner : null;
    g.status = "ended";
    g.paused = null;
    g.offers = noOffers();
    g.result = { winner: seat, reason, points: points || 0 };
    if (reason === "aborted") return;
    if (seat === null) g.score.draws += 1;
    else g.score.wins[seat] += 1;
  };

  // ----------------------------------------------------------------- invites

  const hostSeat = (g) => g.seats.find((seat) => seat.kind === "human" && str(seat.profileId) === g.hostId) || {};

  const inviteFor = (g, profileId, reinvite, by) => {
    const from = by || hostSeat(g);
    const index = g.seats.findIndex(
      (seat) => str(seat.profileId) === str(profileId) || (seat.invited && str(seat.invited.profileId) === str(profileId)),
    );
    return {
      type: "carrom_invite",
      gameId: g.gameId,
      by: str(from.profileId) || g.hostId,
      from: str(from.profileId) || g.hostId,
      to: str(profileId),
      name: from.name || "A connect",
      avatar: from.avatar || null,
      cover: from.cover || null,
      color: index >= 0 ? g.seats[index].color : null,
      variant: g.variant,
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
    send(userRoom(pid), "carrom:invite", { ...invite, serverTs: now() });
    hook("invitesChanged", pid);
    hook("inviteSent", invite);
    return invite;
  };

  const clearInvite = (g, profileId) => {
    const pid = str(profileId);
    const had = g.invites.delete(pid);
    let seatChanged = false;
    g.seats.forEach((seat) => {
      if (seat.invited && str(seat.invited.profileId) === pid) {
        seat.invited = null;
        seat.name = colorName(seat.color);
        seatChanged = true;
      }
    });
    if (had) {
      hook("invitesChanged", pid);
      hook("inviteCleared", pid, g.gameId);
    }
    return had || seatChanged;
  };

  // ---------------------------------------------------------------- presence

  const presenceChanged = (g) => {
    // Online/away flags changed: no new action, but a new version.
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
    if (!wasOnline) presenceChanged(g);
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

  /** Called every `sweepMs`: notices players who went quiet and frees idle games. */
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
      if (g.presence.size === 0 && quietFor > limit && canEvict(g)) {
        games.delete(g.gameId);
      }
    });
  };

  // ----------------------------------------------------------------- actions

  const identity = (ctx, profileId, fallback) => {
    const profile = (ctx && ctx.profiles && ctx.profiles.get(str(profileId))) || {};
    const other = fallback || {};
    return {
      name: cleanText(profile.fullName) || cleanText(other.fullName) || cleanText(other.name),
      avatar: cleanUrl(profile.profilePic) || cleanUrl(other.profilePic) || cleanUrl(other.avatar) || null,
      cover: cleanUrl(profile.coverPic) || cleanUrl(other.coverPic) || cleanUrl(other.cover) || null,
    };
  };

  const ok = (g, extra) => ({ ok: true, gameId: g.gameId, state: publicState(g), ...(extra || {}) });

  // Most actions need the caller to be playing in a running game.
  const player = (g, profileId, { running = true, unpaused = true } = {}) => {
    const seat = seatIndexOf(g, profileId);
    if (seat < 0) return { error: fail("not_member", "You're not in this game.") };
    if (running && g.status !== "playing") return { error: fail("not_playing", "The game isn't running.") };
    if (running && unpaused && g.paused) return { error: fail("paused", "The game is paused.") };
    return { seat };
  };

  const computerSeat = (seat, level) => ({
    ...seat,
    kind: "bot",
    profileId: null,
    name: `Computer (${LEVEL_NAMES[levelOf(level)]})`,
    avatar: null,
    cover: null,
    level: levelOf(level),
    invited: null,
  });

  const actions = {
    /**
     * opponent: { kind: 'bot', level } | { kind: 'local', name, avatar }
     *         | { kind: 'invite', profileId } | { kind: 'open' }
     * color: 'w' | 'b' | 'random' for the host; white plays first.
     * variant: 'classic' | 'points' (see ./rules.js)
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
      const color = payload.color === "w" || payload.color === "b" ? payload.color : random() < 0.5 ? "w" : "b";
      const g = blankGame({ gameId, hostId: pid });
      g.variant = VARIANTS.includes(payload.variant) ? payload.variant : "classic";
      const me = identity(ctx, pid, payload.host);
      g.seats[0] = {
        kind: "human",
        color,
        profileId: pid,
        name: me.name || "Player 1",
        avatar: me.avatar,
        cover: me.cover,
        level: null,
        invited: null,
      };
      const want = payload.opponent || {};
      const target = str(want.profileId);
      let other = {
        kind: "open",
        color: otherColor(color),
        profileId: null,
        name: colorName(otherColor(color)),
        avatar: null,
        cover: null,
        level: null,
        invited: null,
      };
      if (want.kind === "bot") {
        other = computerSeat(other, want.level);
      } else if (want.kind === "local") {
        other = {
          ...other,
          kind: "local",
          name: cleanText(want.name) || "Player 2",
          avatar: cleanUrl(want.avatar) || null,
          cover: cleanUrl(want.cover) || null,
        };
      } else if (want.kind === "invite") {
        if (!isHumanId(target) || target === pid) return fail("bad_request", "Pick a connect to invite.");
        const who = identity(ctx, target, want);
        other.invited = { profileId: target, name: who.name || "Invited player", avatar: who.avatar, cover: who.cover };
        other.name = other.invited.name;
      }
      g.seats[1] = other;
      g.mode = deriveMode(g);
      g.table = newTable(g.variant, colorsOf(g));
      games.set(gameId, g);
      markPresent(g, pid, ctx.socketId);
      if (other.kind === "open") {
        if (other.invited) sendInvite(g, target);
        commit(g, { type: "create", seat: 0 });
      } else {
        startGame(g);
      }
      return ok(g, { seat: 0 });
    },

    join(profileId, payload, ctx, g) {
      const pid = str(profileId);
      if (isMember(g, pid)) {
        addPresence(g, pid, ctx.socketId);
        if (g.invites.has(pid)) clearInvite(g, pid);
      }
      const seat = seatIndexOf(g, pid);
      const invite = g.invites.get(pid) || null;
      const openSeat =
        g.status === "lobby" &&
        g.seats.some((s) => s.kind === "open" && (!s.invited || str(s.invited.profileId) === pid));
      return ok(g, { seat, invite, canJoin: seat < 0 && (Boolean(invite) || openSeat) });
    },

    accept(profileId, payload, ctx, g) {
      const pid = str(profileId);
      if (!isHumanId(pid)) return fail("auth", "Sign in to play.");
      if (isMember(g, pid)) {
        clearInvite(g, pid);
        addPresence(g, pid, ctx.socketId);
        return ok(g, { seat: seatIndexOf(g, pid) });
      }
      const index = g.seats.findIndex((seat) => seat.kind === "open");
      if (g.status !== "lobby" || index < 0) {
        clearInvite(g, pid);
        return fail("started", "This game has already started.");
      }
      const seat = g.seats[index];
      if (seat.invited && str(seat.invited.profileId) !== pid) {
        return fail("full", "This seat is kept for someone else.");
      }
      const who = identity(ctx, pid, payload.connect);
      const invited = seat.invited || {};
      g.seats[index] = {
        ...seat,
        kind: "human",
        profileId: pid,
        name: who.name || invited.name || "Player",
        avatar: who.avatar || invited.avatar || null,
        cover: who.cover || invited.cover || null,
        invited: null,
      };
      clearInvite(g, pid);
      markPresent(g, pid, ctx.socketId);
      startGame(g, { type: "start", joined: index });
      return ok(g, { seat: index });
    },

    decline(profileId, payload, ctx, g) {
      const had = clearInvite(g, profileId);
      const seat = seatIndexOf(g, str(profileId));
      const asked = g.offers.rematch;
      if (had && seat >= 0 && asked && asked.seat !== seat) {
        // The invitation was to another game: that is the answer to it.
        g.offers.rematch = null;
        commit(g, { type: "rematch_declined", seat });
      } else if (had) commit(g, { type: "declined", profileId: str(profileId) });
      return ok(g);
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
        return ok(g, { seat: seated });
      }
      const index = g.seats.findIndex((seat) => seat.kind === "open");
      if (g.status !== "lobby" || index < 0) return fail("started", "You can only invite before the game starts.");
      const previous = g.seats[index].invited && str(g.seats[index].invited.profileId);
      if (previous && previous !== target) clearInvite(g, previous);
      const who = identity(ctx, target, payload.connect);
      g.seats[index].invited = { profileId: target, name: who.name || "Invited player", avatar: who.avatar, cover: who.cover };
      g.seats[index].name = g.seats[index].invited.name;
      sendInvite(g, target, { reinvite: previous === target });
      commit(g, { type: "invited", seat: index, profileId: target });
      return ok(g, { seat: index });
    },

    /** Nudges an opponent who is away, or repeats an invitation nobody answered. */
    reinvite(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      const other = g.seats[1 - seat];
      const target =
        other.kind === "human" && !isOnline(g, other.profileId)
          ? other.profileId
          : other.kind === "open" && other.invited
            ? other.invited.profileId
            : null;
      const sent = target && sendInvite(g, target, { reinvite: true, by: g.seats[seat] }) ? 1 : 0;
      return ok(g, { sent });
    },

    /** Host, before the game starts: play the computer instead of waiting. */
    start(profileId, payload, ctx, g) {
      if (str(profileId) !== g.hostId) return fail("host_only", "Only the host can start the game.");
      if (g.status !== "lobby") return ok(g);
      const index = g.seats.findIndex((seat) => seat.kind === "open");
      if (index >= 0) {
        if (g.seats[index].invited) clearInvite(g, g.seats[index].invited.profileId);
        g.seats[index] = computerSeat(g.seats[index], payload.level);
      }
      startGame(g);
      return ok(g);
    },

    /**
     * { shots, x, dx, dy, power }: see shotProblem() in ./physics.js. `shots` is
     * how many had been played when the client aimed, so a late or repeated
     * send changes nothing.
     */
    shoot(profileId, payload, ctx, g) {
      const { error } = player(g, profileId);
      if (error) return error;
      if (payload.shots != null && Number(payload.shots) !== g.table.shots) {
        return { ...fail("stale", "The board has changed."), state: publicState(g) };
      }
      const seat = turnSeat(g);
      if (seatController(g, seat) !== str(profileId)) return fail("not_your_turn", "It's not your turn.");
      const shot = { x: payload.x, dx: payload.dx, dy: payload.dy, power: payload.power };
      const from = publicTable(g.table).pieces;
      const played = playShot(g.table, shot, { record: false });
      if (played.error) return { ...fail("bad_shot", SHOT_PROBLEMS[played.error] || SHOT_PROBLEMS.other), state: publicState(g) };
      const { outcome } = played;
      g.table = played.table;
      if (outcome.winner !== null) finish(g, outcome);
      else if (g.table.shots >= MAX_SHOTS) finish(g, { winner: null, reason: "too_long" });
      commit(g, { type: "shot", seat, shot, from, shots: g.table.shots, outcome, end: g.status === "ended" ? g.result : null });
      return ok(g);
    },

    /**
     * Where a player is aiming right now, shown to the other one. Not part of
     * the state and not saved: a lost one is replaced by the next.
     */
    aim(profileId, payload, ctx, g) {
      const { error } = player(g, profileId);
      if (error) return error;
      const seat = turnSeat(g);
      if (seatController(g, seat) !== str(profileId)) return fail("not_your_turn");
      if (!hasTwoPeople(g) || now() - g.aimAt < timings.aimMs) return { ok: true, gameId: g.gameId };
      const { x, dx, dy, power } = payload;
      const problem = shotProblem(g.table.pieces, seat, { x, dx, dy, power });
      if (problem === "bad_place") return fail("bad_request");
      // Only the striker's place, while there is no direction yet.
      const aiming = !problem || problem === "blocked";
      g.aimAt = now();
      send(room(g.gameId), "carrom:aim", {
        gameId: g.gameId,
        seat,
        shots: g.table.shots,
        x,
        ...(aiming ? { dx, dy, power } : {}),
      });
      return { ok: true, gameId: g.gameId };
    },

    resign(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { unpaused: false });
      if (error) return error;
      // Two people at one phone: the one whose turn it is gives up.
      const loser = g.mode === "local" ? turnSeat(g) : seat;
      finish(g, { winner: 1 - loser, reason: "resigned" });
      commit(g, { type: "end", seat: loser, end: g.result });
      return ok(g);
    },

    /** Answers the other player's request: { what: 'rematch', yes }. */
    answer(profileId, payload, ctx, g) {
      if (str(payload.what) !== "rematch") return fail("bad_request");
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      const asked = g.offers.rematch;
      if (!asked) return ok(g);
      if (asked.seat !== seat && payload.yes) return actions.rematch(profileId, payload, ctx, g);
      g.offers.rematch = null;
      if (asked.seat === seat) clearInvite(g, g.seats[1 - seat].profileId);
      // Taking back your own request, or turning down theirs.
      commit(g, { type: asked.seat === seat ? "rematch_withdrawn" : "rematch_declined", seat });
      return ok(g);
    },

    /** Another game with the same players and the colours swapped. Two people both have to want it. */
    rematch(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      if (g.status !== "ended") return fail("not_ended", "Finish this game first.");
      const asked = g.offers.rematch;
      if (hasTwoPeople(g) && !(asked && asked.seat !== seat)) {
        if (asked) return ok(g);
        const other = g.seats[1 - seat];
        g.offers.rematch = { seat, at: now() };
        commit(g, { type: "rematch_offer", seat });
        if (!isOnline(g, other.profileId)) sendInvite(g, other.profileId, { reinvite: true, by: g.seats[seat] });
        return ok(g);
      }
      g.seats.forEach((s) => {
        s.color = otherColor(s.color);
      });
      g.seats.forEach((s) => {
        if (s.kind === "human") clearInvite(g, s.profileId);
      });
      g.round += 1;
      startGame(g, { type: "start", rematch: true });
      return ok(g);
    },

    /** Start over with the same colours, when no other person is affected. */
    restart(profileId, payload, ctx, g) {
      const { error } = player(g, profileId, { running: false });
      if (error) return error;
      if (g.status === "lobby") return fail("not_playing", "The game hasn't started.");
      if (hasTwoPeople(g)) return fail("unsupported", "Ask for a rematch instead.");
      startGame(g, { type: "start", restart: true });
      return ok(g);
    },

    pause(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { unpaused: false });
      if (error) return error;
      if (!g.paused) {
        g.paused = { profileId: str(profileId), name: g.seats[seat].name || "A player", at: now() };
        commit(g, { type: "pause", seat });
      }
      return ok(g);
    },

    resume(profileId, payload, ctx, g) {
      const { seat, error } = player(g, profileId, { running: false });
      if (error) return error;
      if (g.paused) {
        g.paused = null;
        commit(g, { type: "resume", seat });
      }
      return ok(g);
    },

    /** The computer takes over for an opponent who went away. */
    replaceBot(profileId, payload, ctx, g) {
      const pid = str(profileId);
      if (g.status === "lobby") return actions.start(profileId, payload, ctx, g);
      const { seat, error } = player(g, pid, { unpaused: false });
      if (error) return error;
      const index = 1 - seat;
      const other = g.seats[index];
      if (other.kind === "bot") return ok(g);
      if (other.kind !== "human") return fail("bad_request", "That player is here with you.");
      const gone = str(other.profileId);
      if (isOnline(g, gone)) return fail("still_here", `${other.name} is still playing.`);
      clearInvite(g, gone);
      g.presence.delete(gone);
      send(userRoom(gone), "carrom:seat:replaced", { gameId: g.gameId, seat: index, serverTs: now() });
      g.seats[index] = computerSeat(other, payload.level);
      g.hostId = pid;
      g.mode = deriveMode(g);
      g.offers = noOffers();
      g.score = { wins: [0, 0], draws: 0 };
      commit(g, { type: "replaced", seat: index });
      return ok(g);
    },

    /** Name, photo and strength of a computer or same-phone player. */
    updateSeat(profileId, payload, ctx, g) {
      if (str(profileId) !== g.hostId) return fail("host_only", "Only the host can change players.");
      const index = Number(payload.playerIndex);
      const seat = g.seats[index];
      if (!seat || (seat.kind !== "bot" && seat.kind !== "local")) {
        return fail("bad_request", "Only computer and same-phone players can be changed.");
      }
      if (seat.kind === "bot" && LEVELS.includes(payload.level) && payload.level !== seat.level) {
        const named = seat.name !== `Computer (${LEVEL_NAMES[levelOf(seat.level)]})`;
        seat.level = payload.level;
        if (!named) seat.name = `Computer (${LEVEL_NAMES[seat.level]})`;
      }
      if (typeof payload.name === "string" && cleanText(payload.name)) seat.name = cleanText(payload.name, 40);
      if (payload.avatar !== undefined) seat.avatar = cleanUrl(payload.avatar) || null;
      commit(g, { type: "seat", seat: index });
      return ok(g);
    },

    leave(profileId, payload, ctx, g) {
      const pid = str(profileId);
      const seat = seatIndexOf(g, pid);
      if (seat < 0) {
        if (clearInvite(g, pid)) commit(g, { type: "declined", profileId: pid });
        return { ok: true, gameId: g.gameId };
      }
      if (g.status === "lobby" || (g.status === "playing" && !hasTwoPeople(g))) {
        removeGame(g, "host_left");
        return { ok: true, gameId: g.gameId, removed: true };
      }
      g.presence.delete(pid);
      if (g.status === "playing") {
        // Walking out loses, unless the game had barely begun.
        const barely = g.table.shots < 2;
        finish(g, barely ? { winner: null, reason: "aborted" } : { winner: 1 - seat, reason: "left" });
        commit(g, { type: "end", seat, end: g.result });
      } else {
        g.offers = noOffers();
        commit(g, { type: "left", seat });
      }
      return { ok: true, gameId: g.gameId };
    },

    state(profileId, payload, ctx, g) {
      return ok(g, { seat: seatIndexOf(g, profileId) });
    },

    presence(profileId, payload, ctx, g) {
      addPresence(g, profileId, ctx.socketId);
      return { ok: true, gameId: g.gameId, version: g.version };
    },

    /** Left the board but kept the seat: the game is saved for later. */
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
      playerCount: 2,
      joined: g.seats.filter((seat) => seat.kind !== "open").length,
      open: g.seats.filter((seat) => seat.kind === "open").length,
      hostName: host.name || "Player",
      hostAvatar: /^https?:/.test(host.avatar || "") ? host.avatar : null,
      variant: g.variant,
      member: isMember(g, profileId),
      players: g.seats.map((seat) => ({ kind: seat.kind, name: seat.name, color: seat.color })),
    };
  };

  /** Ends every game, for a host that is going away. */
  const shutdown = (reason = "host_left") => {
    [...games.values()].forEach((g) => removeGame(g, reason));
  };

  return {
    handle,
    has: (gameId) => games.has(str(gameId)),
    restore,
    toRecord,
    savedSummary,
    describe,
    sweep,
    shutdown,
    newGameId,
    timings,
    games,
  };
}

module.exports = { createCarromCore, DEFAULT_TIMINGS, LEVELS };
