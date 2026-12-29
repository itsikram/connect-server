// Rules that Ludo, chess and carrom share on the server: what a game id looks
// like, who may be invited and how often, how many games one person may start,
// and how much one person may ask for.
const { createLimit } = require("../../utils/limits");

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const fail = (error, message) => ({ ok: false, error, message });
const NO_GAME = fail("not_found", "This game no longer exists.");
const TOO_FAST = fail("too_fast", "Wait a moment and try again.");
const TOO_MANY_GAMES = fail("too_many_games", "You have started many games. Take a short break and try again.");
const TOO_MANY_INVITES = fail("too_fast", "You have sent many invitations. Wait a minute and try again.");
const NO_PERSON = fail("bad_request", "Pick a connect to invite.");
const NOT_TOGETHER = fail("not_allowed", "You can't play with this person.");
const NOT_CHECKED = fail("server_error", "Something went wrong. Try again.");

/** An id or a word somebody sent. Anything else is none: String({ toString: 1 }) throws. */
const str = (value) => (typeof value === "string" || typeof value === "number" ? String(value) : "");

/** A game id, or "". The server makes them up from letters and digits; they become names of rooms and keys in memory. */
const gameIdOf = (value) => {
  const id = str(value);
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : "";
};

// ---------------------------------------------------------------- invitations

// Every invitation is a push and a row in somebody's bell. For all games
// together: a player invites up to three people at once, and nudges now and then.
const invitesBy = createLimit({ windowMs: MINUTE, max: 30 });
const invitesTo = createLimit({ windowMs: MINUTE, max: 4 }); // the same person, also from game to game

/** The rules of one kind of game. `store` answers who blocked whom; without one (tests) nobody did. */
const createGameRules = ({ store = null, now } = {}) => {
  // Twice: a game that is paused and goes on at once calls the others back.
  const ringsAgain = createLimit({ windowMs: 30 * SECOND, max: 2, now });
  // A short game takes a few minutes. An ended one stays in memory for some
  // minutes and in the database.
  const startsNow = createLimit({ windowMs: 10 * MINUTE, max: 30, now });
  const startsToday = createLimit({ windowMs: DAY, max: 300, now });

  const isPerson = (id) => !store?.isProfileId || store.isProfileId(id);

  /** Those of `ids` who blocked this person or were blocked. Throws when the database can't tell. */
  const blockedAmong = async (me, ids) => {
    if (!store?.isBlockedBetween) return [];
    const others = [...new Set(ids.map(str))].filter((id) => id && id !== me);
    const answers = await Promise.all(others.map((id) => store.isBlockedBetween(me, id)));
    return others.filter((_id, index) => answers[index]);
  };

  /** A refusal when a block stands between this person and one of `ids`, or null. */
  const refuseBlocked = async (me, ids) => {
    try {
      return (await blockedAmong(me, ids)).length ? NOT_TOGETHER : null;
    } catch (_e) {
      return NOT_CHECKED;
    }
  };

  /** A refusal when this person may not invite all of `ids` right now, or null. */
  const refuseInvites = async (me, ids) => {
    if (!ids.length) return null;
    if (!ids.every((id) => str(id) && isPerson(id))) return NO_PERSON;
    // Only a look at how many are left: mayRing counts the ones that go out.
    if (!invitesBy(me, ids.length)) return TOO_MANY_INVITES;
    invitesBy(me, -ids.length);
    return refuseBlocked(me, ids);
  };

  /** May this invitation ring now? One repeated again and again is answered as before, but the other person doesn't hear it. */
  const mayRing = (from, to, gameId) => ringsAgain(`${gameId}:${to}`) && invitesTo(`${from}:${to}`) && invitesBy(from);

  /** Runs `make` if this person may start another game: counted first, given back when none came of it. */
  const startGame = async (me, make) => {
    if (!startsToday(me)) return TOO_MANY_GAMES;
    if (!startsNow(me)) {
      startsToday(me, -1);
      return TOO_MANY_GAMES;
    }
    let result;
    try {
      result = await make();
    } finally {
      if (!result?.ok) {
        startsNow(me, -1);
        startsToday(me, -1);
      }
    }
    return result;
  };

  /**
   * For the games for two (chess, carrom): a refusal, or null. Inviting,
   * joining and another round end at a block; a running game may be finished.
   */
  const refuseAction = (action, me, payload, game) => {
    const seated = () => (game?.seats || []).map((seat) => (seat.kind === "human" ? seat.profileId : seat.invited?.profileId));
    if (action === "create") return payload?.opponent?.kind === "invite" ? refuseInvites(me, [payload.opponent.profileId]) : null;
    if (action === "invite") return refuseInvites(me, [payload?.to]);
    if (action === "reinvite") return refuseInvites(me, seated().filter((id) => id && id !== me));
    const sits = (game?.seats || []).some((seat) => seat.kind === "human" && seat.profileId === me);
    // "yes" to a draw or to taking back a move belongs to the running game.
    const plays = (action === "accept" && !sits) || action === "rematch" || (action === "answer" && payload?.yes && !["draw", "takeback"].includes(payload.what));
    return plays ? refuseBlocked(me, seated()) : null;
  };

  return { isPerson, blockedAmong, refuseBlocked, refuseInvites, mayRing, startGame, refuseAction };
};

// ---------------------------------------------------------------- what is sent

const noPhotoData = (item) => {
  const light = { ...item };
  for (const field of ["avatar", "cover"]) if (/^data:/i.test(str(light[field]))) light[field] = null;
  return light;
};

/** Lists of games without the photos picked on a phone: they are up to 32 KB for each player. */
const lightGames = (games) => games.map((game) => ({ ...game, players: (game.players || []).map(noPhotoData) }));

/** The invitations this person may see: none from somebody they blocked since, or who blocked them. */
const openInvites = async (store, me, invites) => {
  if (!invites.length) return invites;
  try {
    const blocked = new Set(await store.blockedAround(me));
    return invites.filter((invite) => !blocked.has(str(invite.by))).map(noPhotoData);
  } catch (_e) {
    return [];
  }
};

// -------------------------------------------------------------- one connection

/**
 * How often one person may ask for a game, their games or their invitations:
 * small questions with big answers. A page that opens, or comes back after a
 * lost connection, needs about three. A player acts a few times a second at most.
 */
const createAskLimits = () => ({
  mayOpen: createLimit({ windowMs: 10 * SECOND, max: 30 }),
  mayAct: createLimit({ windowMs: 10 * SECOND, max: 120 }),
});

const MAX_WATCHED = 20;

/** The rooms of games one connection is in. Some clients don't say that they closed a board, so the oldest one makes place. */
const createWatchedRooms = (socket, roomOf) => {
  const joined = new Set();
  const exitRoom = (gameId) => {
    socket.leave(roomOf(gameId));
    joined.delete(gameId);
  };
  const enterRoom = (gameId) => {
    joined.delete(gameId); // now the newest one
    if (joined.size >= MAX_WATCHED) exitRoom(joined.values().next().value);
    socket.join(roomOf(gameId));
    joined.add(gameId);
  };
  return { joined, enterRoom, exitRoom };
};

module.exports = { str, gameIdOf, NO_GAME, TOO_FAST, MAX_WATCHED, createGameRules, createAskLimits, createWatchedRooms, lightGames, openInvites };
