// Online games of Chor Police, Call Break and 8 Ball Pool on the server: the
// games live in ./core.js; this adds the database (load a game when it is
// needed, save after every change), the real names and photos of the players,
// who may invite whom, and the clock for computer turns. The same as
// ../carrom/host.js, for any game definition.
const crypto = require("crypto");
const { createTableCore } = require("./core");
const { str, createGameRules } = require("../ludo/guard");

const SAVE_DEBOUNCE_MS = 250;

// Cards and chits are dealt with this: nobody can work out a deal from what they have seen.
const secureRandom = () => crypto.randomInt(0, 2 ** 47) / 2 ** 47;

const newGameId = () => `${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;

/** The people a new game asks to invite. */
const invitedIn = (payload) =>
  (Array.isArray(payload?.seats) ? payload.seats.slice(0, 3) : [])
    .filter((seat) => seat?.kind === "invite")
    .map((seat) => str(seat.profileId));

function createParlorHost(options) {
  const { game, io, store = null, hooks = {}, log = () => {}, timings, now, random = secureRandom } = options;
  const saveDebounceMs = options.saveDebounceMs ?? SAVE_DEBOUNCE_MS;
  const rules = createGameRules({ store, now });
  const inviteEvent = `${game.key}:invite`;
  const aimEvent = `${game.key}:aim`;

  // ---- saving: at most one write per game at a time, the latest state wins
  const saves = new Map(); // gameId -> { timer, running, again, game }

  const flush = (gameId) => {
    const entry = saves.get(gameId);
    if (!entry) return Promise.resolve();
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.running) {
      entry.again = true;
      return entry.running;
    }
    const record = core.toRecord(entry.game);
    entry.running = Promise.resolve()
      .then(() => store.saveGame(record))
      .catch((error) => log("save-failed", { gameId, message: error?.message }))
      .then(() => {
        entry.running = null;
        if (entry.again && !entry.game.removed) {
          entry.again = false;
          return flush(gameId);
        }
        if (!entry.timer) saves.delete(gameId);
        return undefined;
      });
    return entry.running;
  };

  const save = (table) => {
    if (!store || table.removed) return;
    const entry = saves.get(table.gameId) || { timer: null, running: null, again: false, game: table };
    entry.game = table;
    saves.set(table.gameId, entry);
    if (entry.running) entry.again = true;
    else if (!entry.timer) entry.timer = setTimeout(() => flush(table.gameId), saveDebounceMs);
  };

  const removed = (table) => {
    if (!store) return;
    const entry = saves.get(table.gameId);
    if (entry?.timer) clearTimeout(entry.timer);
    saves.delete(table.gameId);
    Promise.resolve(entry?.running)
      .then(() => store.deleteGame(table.gameId))
      .catch(() => {});
  };

  // The core tells about an invitation three times in a row: to the other
  // person, to their list, and for the bell. One that may not ring only
  // appears in the list; the sender gets the usual answer.
  let quiet = false;

  const core = createTableCore({
    game,
    newGameId,
    timings,
    now,
    random,
    log,
    emit: (target, event, payload) => {
      if (event === inviteEvent) quiet = !rules.mayRing(payload.by, payload.to, payload.gameId);
      if (quiet) return;
      const to = io?.to(target);
      // An aim that can't be sent right now is old by the time it could be.
      if (event === aimEvent) to?.volatile.emit(event, payload);
      else to?.emit(event, payload);
    },
    hooks: {
      save,
      removed,
      invitesChanged: (profileId) => {
        hooks.onInvitesChanged?.(profileId);
      },
      inviteSent: (invite) => {
        if (!quiet) store?.notifyInvite?.(io, invite)?.catch?.(() => {});
        quiet = false;
      },
      inviteCleared: (profileId, gameId) => {
        store?.clearInviteNotifications?.(profileId, gameId)?.catch?.(() => {});
      },
    },
  });

  // ---- the clock: computer turns, waits and who is still there. It only runs
  // while there is a game in memory.
  let clock = null;
  let sweptAt = Date.now();

  const beat = () => {
    core.tick();
    if (Date.now() - sweptAt >= core.timings.sweepMs) {
      sweptAt = Date.now();
      core.sweep({
        // Without a database a running game only exists here, so it stays.
        canEvict: (table) => !saves.has(table.gameId) && (table.status === "ended" || Boolean(store?.ready?.())),
      });
    }
    if (!core.games.size) {
      clearInterval(clock);
      clock = null;
    }
  };

  const wake = () => {
    if (clock || !core.games.size) return;
    clock = setInterval(beat, core.timings.tickMs);
    clock.unref?.();
  };

  // ---- loading a saved game back into memory
  const hydrating = new Map(); // gameId -> Promise
  const hydrate = (gameId) => {
    if (!store || !gameId || core.has(gameId)) return Promise.resolve();
    if (hydrating.has(gameId)) return hydrating.get(gameId);
    const pending = Promise.resolve()
      .then(() => store.loadGame(gameId))
      .then((row) => {
        if (row) core.restore(row);
        wake();
      })
      .catch((error) => log("restore-failed", { gameId, message: error?.message }))
      .finally(() => hydrating.delete(gameId));
    hydrating.set(gameId, pending);
    return pending;
  };

  // ---- who may invite, join and play again

  /** A refusal, or null. Inviting, joining and another round end at a block; a running game may be finished. */
  const refuseAction = (action, me, payload, table) => {
    if (action === "create") return rules.refuseInvites(me, invitedIn(payload));
    if (action === "invite") return rules.refuseInvites(me, [str(payload?.to)]);
    const seats = table?.seats || [];
    // Everybody else who has a seat or is asked to take one.
    const others = seats
      .map((seat) => str(seat.kind === "human" ? seat.profileId : seat.invited?.profileId))
      .filter((id) => id && id !== me);
    if (action === "reinvite") return rules.refuseInvites(me, others);
    const sits = seats.some((seat) => seat.kind === "human" && seat.profileId === me);
    const plays = (action === "accept" && !sits) || action === "rematch" || (action === "answer" && payload?.yes);
    return plays ? rules.refuseBlocked(me, others) : null;
  };

  /** Whose name and photo an action writes into a seat. */
  const peopleIn = (action, me, payload) => {
    if (action === "create") return [me, ...invitedIn(payload)];
    if (action === "accept") return [me];
    if (action === "invite") return [str(payload?.to)];
    return [];
  };

  const loadProfiles = async (ids) => {
    const wanted = ids.filter(Boolean);
    if (!wanted.length || !store?.loadProfiles) return new Map();
    try {
      return await store.loadProfiles(wanted);
    } catch (_e) {
      return new Map();
    }
  };

  const handle = async (action, profileId, payload = {}, ctx = {}) => {
    const me = str(profileId);
    const gameId = str(payload?.gameId);
    const play = async () => {
      const refused = await refuseAction(action, me, payload, core.games.get(gameId));
      if (refused) return refused;
      const profiles = await loadProfiles(peopleIn(action, me, payload));
      const result = core.handle(action, me, payload || {}, { socketId: ctx?.socketId, profiles });
      wake();
      return result;
    };
    if (action === "create") return rules.startGame(me, play);
    // An aim comes many times a second, and only matters in a game that is being
    // played (and so in memory): never ask the database for one.
    if (action !== "aim") await hydrate(gameId);
    return play();
  };

  /** Unfinished games in the database that are not in memory right now. */
  const savedSummaries = async (profileId) => {
    if (!store?.listGamesForPlayer) return [];
    try {
      const rows = await store.listGamesForPlayer(str(profileId));
      return rows.filter((row) => !core.has(row.gameId)).map((row) => core.savedSummary(row, profileId));
    } catch (error) {
      log("restore-failed", { profileId: str(profileId), message: error?.message });
      return [];
    }
  };

  const stop = async () => {
    clearInterval(clock);
    clock = null;
    await Promise.all([...saves.keys()].map(flush));
  };

  return { handle, savedSummaries, newGameId, stop, games: core.games, core, ticking: () => Boolean(clock) };
}

module.exports = { createParlorHost };
