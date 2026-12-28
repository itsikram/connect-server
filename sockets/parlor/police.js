// Chor Police: four players, four secret chits, and one guess a round. The
// table around it (seats, turns, computer players) is ./core.js.
//
// Identical copies (../../../expo-connect-app/scripts/sync-parlor.js):
//   web/src/pages/parlor/lib/police.js and expo-connect-app/src/lib/parlor/police.js.
// Plain JavaScript without object spread (the website's build loses the exports).
"use strict";

const SEATS = 4;
const ROUNDS = [5, 10, 20];
const AUTO_NEXT_MS = 7000;
const CHITS = ["babu", "police", "dakat", "chor"];
const POINTS = { babu: 1000, police: 800, dakat: 600, chor: 400 };
const PHASES = ["guess", "reveal", "over"];

const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const isSeat = (value) => isInt(value, 0, SEATS - 1);
const four = (value) => Array.isArray(value) && value.length === SEATS;
const clone = (value) => JSON.parse(JSON.stringify(value));
const refuse = (error, message) => ({ error, message });

const options = (raw) => ({ rounds: ROUNDS.includes(raw && raw.rounds) ? raw.rounds : ROUNDS[0] });

const deal = (random) => {
  const chits = CHITS.slice();
  for (let i = chits.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const kept = chits[i];
    chits[i] = chits[j];
    chits[j] = kept;
  }
  return chits;
};

/** Police and chor only score when the guess goes their way. */
const pointsFor = (chits, correct) =>
  chits.map((chit) => {
    if (chit === "police") return correct ? POINTS.police : 0;
    if (chit === "chor") return correct ? 0 : POINTS.chor;
    return POINTS[chit];
  });

const create = (raw, random) => {
  const chits = deal(random);
  return {
    seq: 0,
    phase: "guess",
    round: 1,
    rounds: options(raw).rounds,
    chits,
    police: chits.indexOf("police"),
    babu: chits.indexOf("babu"),
    totals: [0, 0, 0, 0],
    last: null,
    history: [],
  };
};

const actor = (match) => (match.phase === "guess" ? match.police : null);

const anyone = (match, move) => Boolean(move) && move.type === "next" && match.phase === "reveal";

const move = (match, seat, wanted, random) => {
  const type = wanted && wanted.type;
  if (match.phase === "over") return refuse("over", "The game is over.");
  if (type === "next") {
    if (match.phase !== "reveal") return refuse("illegal", "Make your guess first.");
    const next = clone(match);
    next.seq += 1;
    next.round += 1;
    next.phase = "guess";
    next.chits = deal(random);
    next.police = next.chits.indexOf("police");
    next.babu = next.chits.indexOf("babu");
    return { match: next, event: { type: "deal", round: next.round } };
  }
  if (type !== "guess" || match.phase !== "guess") return refuse("illegal", "You can't do that now.");
  if (seat !== match.police) return refuse("not_your_turn", "Only the police can guess.");
  const guess = wanted.seat;
  if (!isSeat(guess) || guess === match.police || guess === match.babu) {
    return refuse("illegal", "Pick one of the two hidden players.");
  }
  const correct = match.chits[guess] === "chor";
  const points = pointsFor(match.chits, correct);
  const next = clone(match);
  next.seq += 1;
  next.phase = next.round === next.rounds ? "over" : "reveal";
  next.totals = next.totals.map((total, i) => total + points[i]);
  next.history.push(points);
  next.last = { round: next.round, police: seat, guess, correct, chits: next.chits.slice(), points: points.slice() };
  const event = { type: "guess", seat, guess, correct };
  if (next.phase === "over") event.gameOver = true;
  return { match: next, event };
};

const view = (match, seats) => {
  const open = match.phase !== "guess";
  return {
    seq: match.seq,
    phase: match.phase,
    round: match.round,
    rounds: match.rounds,
    chits: match.chits.map((chit, i) =>
      open || i === match.police || i === match.babu || seats.includes(i) ? chit : null,
    ),
    police: match.police,
    babu: match.babu,
    totals: match.totals.slice(),
    last: match.last ? clone(match.last) : null,
    history: clone(match.history),
  };
};

/**
 * Nobody can know who the chor is. What the police can choose is who gets no
 * chance of the chor's 400: the one they name. So better players name a rival.
 */
const bot = (seen, seat, level, random) => {
  const suspects = [0, 1, 2, 3].filter((i) => i !== seen.police && i !== seen.babu);
  const coin = () => suspects[random() < 0.5 ? 0 : 1];
  const name = (target) => ({ type: "guess", seat: target });
  if (level === "easy") return name(coin());
  if (level !== "hard") {
    const first = suspects[0];
    const second = suspects[1];
    if (seen.totals[first] === seen.totals[second]) return name(coin());
    const ahead = seen.totals[first] > seen.totals[second] ? first : second;
    const behind = ahead === first ? second : first;
    return name(random() < 0.75 ? ahead : behind);
  }
  // Hard: looks at both ways the chits can lie for each of the two names.
  const last = seen.round === seen.rounds;
  const worth = (target) => {
    const other = suspects[0] === target ? suspects[1] : suspects[0];
    let sum = 0;
    [target, other].forEach((chor) => {
      const dakat = chor === target ? other : target;
      const chits = [];
      chits[seen.police] = "police";
      chits[seen.babu] = "babu";
      chits[chor] = "chor";
      chits[dakat] = "dakat";
      const points = pointsFor(chits, chor === target);
      const totals = seen.totals.map((total, i) => total + points[i]);
      const rivals = totals.filter((_t, i) => i !== seat);
      const best = Math.max.apply(null, rivals);
      const margin = totals[seat] - best;
      // In the last round only winning counts; the margin settles equal chances.
      if (last) {
        const tied = rivals.filter((t) => t === totals[seat]).length;
        sum += (margin > 0 ? 1 : margin === 0 ? 1 / (tied + 1) : 0) * 1000000;
      }
      sum += margin;
    });
    return sum;
  };
  const a = worth(suspects[0]);
  const b = worth(suspects[1]);
  return name(a === b ? coin() : a > b ? suspects[0] : suspects[1]);
};

const auto = (match) => (match.phase === "reveal" ? { after: AUTO_NEXT_MS, move: { type: "next" } } : null);

const scores = (match) => match.totals.slice();

const result = (match) => {
  if (match.phase !== "over") return null;
  const best = Math.max.apply(null, match.totals);
  const winners = [0, 1, 2, 3].filter((i) => match.totals[i] === best);
  const out = { winner: winners.length === 1 ? winners[0] : null, reason: "points", scores: scores(match) };
  if (winners.length > 1) out.winners = winners;
  return out;
};

const isDeal = (chits) => four(chits) && CHITS.every((name) => chits.includes(name));

/** The points of a finished round: babu and dakat scored, and police or chor. */
const isRound = (points) => {
  if (!four(points)) return false;
  const sorted = points.slice().sort((a, b) => a - b).join();
  return sorted === "0,600,800,1000" || sorted === "0,400,600,1000";
};

const same = (a, b) => four(a) && four(b) && a.every((value, i) => value === b[i]);

/** A saved match, checked; anything that could not have happened is refused. */
const load = (saved) => {
  if (!saved || typeof saved !== "object") return null;
  const m = saved;
  if (!isInt(m.seq, 0, Number.MAX_SAFE_INTEGER) || !PHASES.includes(m.phase)) return null;
  if (!ROUNDS.includes(m.rounds) || !isInt(m.round, 1, m.rounds)) return null;
  if (m.phase === "over" && m.round !== m.rounds) return null;
  if (m.phase === "reveal" && m.round === m.rounds) return null;
  if (!isDeal(m.chits)) return null;
  if (m.police !== m.chits.indexOf("police") || m.babu !== m.chits.indexOf("babu")) return null;
  const played = m.phase === "guess" ? m.round - 1 : m.round;
  if (!Array.isArray(m.history) || m.history.length !== played || !m.history.every(isRound)) return null;
  const totals = [0, 1, 2, 3].map((i) => m.history.reduce((sum, points) => sum + points[i], 0));
  if (!same(m.totals, totals)) return null;
  let last = null;
  if (played) {
    const l = m.last;
    if (!l || l.round !== played || !isDeal(l.chits)) return null;
    if (l.police !== l.chits.indexOf("police")) return null;
    if (!isSeat(l.guess) || l.chits[l.guess] === "police" || l.chits[l.guess] === "babu") return null;
    if (l.correct !== (l.chits[l.guess] === "chor")) return null;
    const points = pointsFor(l.chits, l.correct);
    if (!same(l.points, points) || !same(m.history[played - 1], points)) return null;
    if (m.phase !== "guess" && !same(l.chits, m.chits)) return null;
    last = {
      round: l.round,
      police: l.police,
      guess: l.guess,
      correct: l.correct,
      chits: l.chits.slice(),
      points,
    };
  } else if (m.last !== null) {
    return null;
  }
  return {
    seq: m.seq,
    phase: m.phase,
    round: m.round,
    rounds: m.rounds,
    chits: m.chits.slice(),
    police: m.police,
    babu: m.babu,
    totals,
    last,
    history: clone(m.history),
  };
};

const policeGame = {
  key: "police",
  title: "Chor Police",
  seats: SEATS,
  botClient: false,
  options,
  create,
  actor,
  anyone,
  move,
  view,
  bot,
  auto,
  result,
  scores,
  load,
};

module.exports = { policeGame, POINTS, CHITS, ROUNDS, AUTO_NEXT_MS };
