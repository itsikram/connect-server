// A small game for the tests of the host and the sockets: each seat holds a
// secret word, seats take turns, and a turn may win or start a wait.
const crypto = require("crypto");

const secret = (seat) => `secret-${seat}-${crypto.randomBytes(6).toString("hex")}`;

const standIn = (key, seats, extra = {}) => ({
  key,
  title: "Stand-in",
  seats,
  botClient: false,
  options: (raw) => ({ rounds: raw.rounds === 10 ? 10 : 5 }),
  create: () => ({ seq: 1, turn: 0, waiting: false, winner: null, played: [], secrets: Array.from({ length: seats }, (_v, i) => secret(i)) }),
  actor: (match) => (match.winner === null ? match.turn : null),
  anyone: (match, move) => move.type === "next" && match.waiting,
  move: (match, seat, move) => {
    const next = JSON.parse(JSON.stringify(match));
    next.seq += 1;
    if (move.type === "next" && match.waiting) {
      next.waiting = false;
      return { match: next, event: { type: "next" } };
    }
    if (move.type !== "play" || match.waiting) return { error: "illegal", message: "You can't do that now." };
    next.played.push(seat);
    next.turn = (seat + 1) % seats;
    next.waiting = Boolean(move.wait);
    if (move.win) next.winner = seat;
    return { match: next, event: { type: "play", seat } };
  },
  view: (match, mine) => ({
    seq: match.seq,
    turn: match.turn,
    waiting: match.waiting,
    played: match.played.slice(),
    secrets: match.secrets.map((word, i) => (mine.includes(i) ? word : null)),
  }),
  bot: () => ({ type: "play" }),
  auto: (match) => (match.waiting ? { after: 7000, move: { type: "next" } } : null),
  result: (match) => (match.winner === null ? null : { winner: match.winner, reason: "won", scores: [] }),
  scores: (match) => Array.from({ length: seats }, (_v, i) => match.played.filter((seat) => seat === i).length),
  load: (saved) => (Array.isArray(saved?.secrets) ? saved : null),
  ...extra,
});

const aimingGame = () =>
  standIn("pool", 2, {
    botClient: true,
    aimProblem: (_match, _seat, aim) => (Number.isInteger(aim.dx) ? { dx: aim.dx } : null),
  });

module.exports = { standIn, aimingGame };
