// Online carrom games on the server: the games live in ./core.js; this adds the
// database (load a game when it is needed, save after every change) and the
// real names and photos of the players. The same as ../chess/host.js, but for
// the live aim.
const crypto = require("crypto");
const { createCarromCore } = require("./core");
const { str, createGameRules } = require("../ludo/guard");

const SAVE_DEBOUNCE_MS = 250;

const newGameId = () => `${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;

function createCarromHost(options = {}) {
  const { io, store = null, hooks = {}, log = () => {}, timings, now, random } = options;
  const saveDebounceMs = options.saveDebounceMs ?? SAVE_DEBOUNCE_MS;
  const rules = createGameRules({ store, now });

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

  const save = (game) => {
    if (!store || game.removed) return;
    const entry = saves.get(game.gameId) || { timer: null, running: null, again: false, game };
    entry.game = game;
    saves.set(game.gameId, entry);
    if (entry.running) entry.again = true;
    else if (!entry.timer) entry.timer = setTimeout(() => flush(game.gameId), saveDebounceMs);
  };

  const removed = (game) => {
    if (!store) return;
    const entry = saves.get(game.gameId);
    if (entry?.timer) clearTimeout(entry.timer);
    saves.delete(game.gameId);
    Promise.resolve(entry?.running)
      .then(() => store.deleteGame(game.gameId))
      .catch(() => {});
  };

  // The core tells about an invitation three times in a row: to the other
  // person, to their list, and for the bell. One that may not ring only
  // appears in the list; the sender gets the usual answer.
  let quiet = false;

  const core = createCarromCore({
    newGameId,
    timings,
    now,
    random,
    log,
    emit: (target, event, payload) => {
      if (event === "carrom:invite") quiet = !rules.mayRing(payload.by, payload.to, payload.gameId);
      if (quiet) return;
      const to = io?.to(target);
      // An aim that can't be sent right now is old by the time it could be.
      if (event === "carrom:aim") to?.volatile.emit(event, payload);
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

  // ---- loading a saved game back into memory
  const hydrating = new Map(); // gameId -> Promise
  const hydrate = (gameId) => {
    if (!store || !gameId || core.has(gameId)) return Promise.resolve();
    if (hydrating.has(gameId)) return hydrating.get(gameId);
    const pending = Promise.resolve()
      .then(() => store.loadGame(gameId))
      .then((row) => {
        if (row) core.restore(row);
      })
      .catch((error) => log("restore-failed", { gameId, message: error?.message }))
      .finally(() => hydrating.delete(gameId));
    hydrating.set(gameId, pending);
    return pending;
  };

  /** Whose name and photo an action writes into a seat. */
  const peopleIn = (action, profileId, payload) => {
    if (action === "create") return [profileId, payload?.opponent?.kind === "invite" ? payload.opponent.profileId : null];
    if (action === "accept") return [profileId];
    if (action === "invite") return [payload?.to];
    return [];
  };

  const loadProfiles = async (ids) => {
    const wanted = ids.map(str).filter(Boolean);
    if (!wanted.length || !store?.loadProfiles) return new Map();
    try {
      return await store.loadProfiles(wanted);
    } catch (_e) {
      return new Map();
    }
  };

  const handle = async (action, profileId, payload = {}, ctx = {}) => {
    const me = str(profileId);
    const play = async () => {
      const refused = await rules.refuseAction(action, me, payload, core.games.get(str(payload?.gameId)));
      if (refused) return refused;
      const profiles = await loadProfiles(peopleIn(action, profileId, payload));
      return core.handle(action, me, payload || {}, { socketId: ctx?.socketId, profiles });
    };
    if (action === "create") return rules.startGame(me, play);
    // An aim comes many times a second, and only matters in a game that is being
    // played (and so in memory): never ask the database for one.
    if (action !== "aim") await hydrate(str(payload?.gameId));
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

  const sweepTimer = setInterval(() => {
    core.sweep({
      // Without a database a running game only exists here, so it stays.
      canEvict: (game) => !saves.has(game.gameId) && (game.status === "ended" || Boolean(store?.ready?.())),
    });
  }, core.timings.sweepMs);
  sweepTimer.unref?.();

  const stop = async () => {
    clearInterval(sweepTimer);
    await Promise.all([...saves.keys()].map(flush));
  };

  return { handle, savedSummaries, newGameId, stop, games: core.games, core };
}

module.exports = { createCarromHost };
