// Call Break: four players, spades are trump, five rounds of bid and play. The
// table around it (seats, turns, computer players) is ./core.js.
//
// Cards are 0..51: suit = floor(card / 13) (spades, hearts, clubs, diamonds),
// rank = card % 13 (0 is a two, 12 an ace). Scores are whole tenths.
//
// Identical copies (../../../expo-connect-app/scripts/sync-parlor.js):
//   web/src/pages/parlor/lib/callbreak.js and expo-connect-app/src/lib/parlor/callbreak.js.
// Plain JavaScript without object spread (the website's build loses the exports).
"use strict";

const SEATS = 4;
const ROUNDS = 5;
const HAND = 13;
const DECK = 52;
const SPADES = 0;
const JACK = 9;
const AUTO_NEXT_MS = 12000;
const PHASES = ["bid", "play", "roundEnd", "over"];
// How much thinking the hard computer may do for one move.
const BID_DEALS = 60;
const PLAYOUTS = 320;
const MAX_DEALS = 48;

const suitOf = (card) => Math.floor(card / HAND);
const rankOf = (card) => card % HAND;
const after = (seat) => (seat + 1) % SEATS;
const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const four = (value) => Array.isArray(value) && value.length === SEATS;
const clone = (value) => JSON.parse(JSON.stringify(value));
const ascending = (a, b) => a - b;
const refuse = (error, message) => ({ error, message });
const roundScore = (bid, tricks) => (tricks >= bid ? bid * 10 + (tricks - bid) : -bid * 10);

// ---------------------------------------------------------------- the rules

const beats = (card, best) =>
  suitOf(card) === suitOf(best) ? rankOf(card) > rankOf(best) : suitOf(card) === SPADES;

/** Which entry of a trick is winning it. */
const winning = (cards) => {
  let best = 0;
  for (let i = 1; i < cards.length; i += 1) if (beats(cards[i].card, cards[best].card)) best = i;
  return best;
};

const topRank = (cards, suit) =>
  cards.reduce((top, c) => (suitOf(c.card) === suit ? Math.max(top, rankOf(c.card)) : top), -1);

/** The cards of `hand` that may be played on the trick so far. */
const legalCards = (hand, cards) => {
  if (!cards.length) return hand.slice();
  const led = suitOf(cards[0].card);
  const follow = hand.filter((card) => suitOf(card) === led);
  if (follow.length) {
    // Once somebody has trumped, a higher card of the led suit wins nothing.
    if (led !== SPADES && topRank(cards, SPADES) >= 0) return follow;
    const best = topRank(cards, led);
    const higher = follow.filter((card) => rankOf(card) > best);
    return higher.length ? higher : follow;
  }
  const top = topRank(cards, SPADES);
  const trumps = hand.filter((card) => suitOf(card) === SPADES && rankOf(card) > top);
  return trumps.length ? trumps : hand.slice();
};

/** A hand nobody has to sit through: at least one spade and one J, Q, K or A. */
const fair = (hand) => hand.some((card) => suitOf(card) === SPADES) && hand.some((card) => rankOf(card) >= JACK);

const shuffle = (list, random) => {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const kept = list[i];
    list[i] = list[j];
    list[j] = kept;
  }
  return list;
};

const fullDeck = () => {
  const deck = [];
  for (let card = 0; card < DECK; card += 1) deck.push(card);
  return deck;
};

const deal = (random) => {
  for (;;) {
    const deck = shuffle(fullDeck(), random);
    const hands = [0, 1, 2, 3].map((seat) => deck.slice(seat * HAND, (seat + 1) * HAND).sort(ascending));
    if (hands.every(fair)) return hands;
  }
};

const freshRound = (match, random) => {
  const first = after(match.dealer);
  match.phase = "bid";
  match.turn = first;
  match.hands = deal(random);
  match.bids = [null, null, null, null];
  match.tricks = [0, 0, 0, 0];
  match.trick = { leader: first, cards: [] };
  match.lastTrick = null;
  match.played = [];
  return match;
};

const options = () => ({ rounds: ROUNDS });

// The first dealer sits before the host and moves on with every new game.
const create = (_options, random, game) =>
  freshRound(
    {
      seq: 0,
      round: 1,
      rounds: ROUNDS,
      dealer: (((Math.trunc(game) || 1) + 2) % SEATS + SEATS) % SEATS,
      totals: [0, 0, 0, 0],
      history: [],
    },
    random,
  );

const actor = (match) => (match.phase === "bid" || match.phase === "play" ? match.turn : null);

const anyone = (match, wanted) => Boolean(wanted) && wanted.type === "next" && match.phase === "roundEnd";

const move = (match, seat, wanted, random) => {
  const type = wanted && wanted.type;
  if (match.phase === "over") return refuse("over", "The game is over.");
  if (type === "next") {
    if (match.phase !== "roundEnd") return refuse("illegal", "The round isn't over.");
    const next = clone(match);
    next.seq += 1;
    next.round += 1;
    next.dealer = after(next.dealer);
    freshRound(next, random);
    return { match: next, event: { type: "deal", round: next.round } };
  }
  if (type === "bid") {
    if (match.phase !== "bid") return refuse("illegal", "Bidding is over.");
    if (seat !== match.turn) return refuse("not_your_turn", "It's not your turn.");
    const bid = wanted.bid;
    if (!isInt(bid, 1, HAND)) return refuse("illegal", "Bid from 1 to 13.");
    const next = clone(match);
    next.seq += 1;
    next.bids[seat] = bid;
    next.turn = after(seat);
    if (next.bids.every((b) => b !== null)) next.phase = "play";
    return { match: next, event: { type: "bid", seat, bid } };
  }
  if (type !== "card" || match.phase !== "play") return refuse("illegal", "You can't do that now.");
  if (seat !== match.turn) return refuse("not_your_turn", "It's not your turn.");
  const card = wanted.card;
  if (!match.hands[seat].includes(card)) return refuse("illegal", "You don't have that card.");
  if (!legalCards(match.hands[seat], match.trick.cards).includes(card)) {
    return refuse("illegal", "You can't play that card now.");
  }
  const next = clone(match);
  const event = { type: "card", seat, card };
  next.seq += 1;
  next.hands[seat] = next.hands[seat].filter((c) => c !== card);
  next.trick.cards.push({ seat, card });
  if (next.trick.cards.length < SEATS) {
    next.turn = after(seat);
    return { match: next, event };
  }
  const winner = next.trick.cards[winning(next.trick.cards)].seat;
  next.tricks[winner] += 1;
  next.played = next.played.concat(next.trick.cards);
  next.lastTrick = { winner, cards: next.trick.cards };
  next.trick = { leader: winner, cards: [] };
  next.turn = winner;
  event.trickWon = winner;
  if (next.played.length === DECK) {
    const points = next.bids.map((bid, i) => roundScore(bid, next.tricks[i]));
    next.history.push(points);
    next.totals = next.totals.map((total, i) => total + points[i]);
    next.phase = next.round === next.rounds ? "over" : "roundEnd";
    next.turn = null;
    event.roundOver = true;
  }
  return { match: next, event };
};

const view = (match, seats) => ({
  seq: match.seq,
  phase: match.phase,
  round: match.round,
  rounds: match.rounds,
  dealer: match.dealer,
  turn: match.turn,
  hands: match.hands.map((hand, i) => (seats.includes(i) ? hand.slice() : null)),
  counts: match.hands.map((hand) => hand.length),
  bids: match.bids.slice(),
  tricks: match.tricks.slice(),
  trick: clone(match.trick),
  lastTrick: match.lastTrick ? clone(match.lastTrick) : null,
  // Cards of the finished tricks of this round, in the order they were played.
  played: clone(match.played),
  legal:
    match.phase === "play" && seats.includes(match.turn)
      ? legalCards(match.hands[match.turn], match.trick.cards)
      : [],
  totals: match.totals.slice(),
  history: clone(match.history),
});

// -------------------------------------------------------- the computer player

/** Tricks a hand looks good for, from its high cards, long spades and short suits. */
const strength = (hand) => {
  const suits = [0, 1, 2, 3].map((suit) => hand.filter((card) => suitOf(card) === suit).map(rankOf));
  const trumps = suits[SPADES].length;
  let total = 0;
  suits.forEach((ranks, suit) => {
    const length = ranks.length;
    if (ranks.includes(12)) total += 1;
    if (ranks.includes(11) && length >= 2) total += suit === SPADES ? 0.9 : 0.65;
    if (ranks.includes(10) && length >= 3) total += suit === SPADES ? 0.6 : 0.25;
    if (suit !== SPADES && length < 2 && trumps >= 2) total += length ? 0.35 : 0.7;
  });
  return total + Math.max(0, trumps - 3) * 0.7;
};

const bidFor = (value) => Math.max(1, Math.min(8, Math.floor(value + 0.25)));

const lowest = (cards) =>
  cards.reduce((best, card) => {
    // Trumps are kept while anything else can be thrown away.
    const weight = (c) => rankOf(c) + (suitOf(c) === SPADES ? HAND : 0);
    return weight(card) < weight(best) ? card : best;
  });
const highest = (cards) => cards.reduce((best, card) => (rankOf(card) > rankOf(best) ? card : best));

/** A sensible card from `legal`: win cheaply while tricks are needed, else throw low. */
const sensible = (legal, cards, need) => {
  if (legal.length === 1) return legal[0];
  if (!cards.length) {
    if (!need) return lowest(legal);
    const aces = legal.filter((card) => suitOf(card) !== SPADES && rankOf(card) === 12);
    if (aces.length) return aces[0];
    const trumps = legal.filter((card) => suitOf(card) === SPADES);
    if (trumps.length >= 5) return highest(trumps);
    return lowest(legal);
  }
  const best = cards[winning(cards)].card;
  const winners = legal.filter((card) => beats(card, best));
  if (!winners.length) return lowest(legal);
  if (cards.length === SEATS - 1) return lowest(winners);
  if (!need) {
    const losers = legal.filter((card) => !beats(card, best));
    return losers.length ? highest(losers) : lowest(winners);
  }
  // Not the last to play: go high in the led suit, but never waste a big trump.
  return suitOf(winners[0]) === SPADES ? lowest(winners) : highest(winners);
};

/**
 * What the played cards say about the others: the highest rank each seat can
 * still hold in each suit (-1: none), because the rules made them show it.
 */
const limits = (tricks) => {
  const top = [0, 1, 2, 3].map(() => [12, 12, 12, 12]);
  const cap = (seat, suit, rank) => {
    top[seat][suit] = Math.min(top[seat][suit], rank);
  };
  tricks.forEach((cards) => {
    for (let i = 1; i < cards.length; i += 1) {
      const before = cards.slice(0, i);
      const seat = cards[i].seat;
      const card = cards[i].card;
      const led = suitOf(before[0].card);
      const trumpTop = topRank(before, SPADES);
      if (suitOf(card) === led) {
        const best = topRank(before, led);
        if ((led === SPADES || trumpTop < 0) && rankOf(card) < best) cap(seat, led, best);
      } else {
        cap(seat, led, -1);
        if (suitOf(card) !== SPADES || rankOf(card) < trumpTop) cap(seat, SPADES, trumpTop);
      }
    }
  });
  return top;
};

/** One way the cards this player cannot see might lie. */
const imagine = (seen, seat, random) => {
  const gone = seen.played.concat(seen.trick.cards).map((c) => c.card);
  const mine = seen.hands[seat];
  const unseen = fullDeck().filter((card) => !mine.includes(card) && !gone.includes(card));
  const tricks = [];
  for (let i = 0; i < seen.played.length; i += SEATS) tricks.push(seen.played.slice(i, i + SEATS));
  tricks.push(seen.trick.cards);
  const top = limits(tricks);
  const others = [0, 1, 2, 3].filter((i) => i !== seat);
  const holders = (card) => others.filter((i) => rankOf(card) <= top[i][suitOf(card)]);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const hands = [[], [], [], []];
    hands[seat] = mine.slice();
    const cards = shuffle(unseen.slice(), random);
    // Cards only few seats can hold are placed first.
    cards.sort((a, b) => holders(a).length - holders(b).length);
    const fits = cards.every((card) => {
      const open = holders(card).filter((i) => hands[i].length < seen.counts[i]);
      if (!open.length) return false;
      let pick = random() * open.reduce((sum, i) => sum + seen.counts[i] - hands[i].length, 0);
      const taker = open.find((i) => {
        pick -= seen.counts[i] - hands[i].length;
        return pick < 0;
      });
      hands[taker === undefined ? open[0] : taker].push(card);
      return true;
    });
    if (fits) return hands;
  }
  const hands = [[], [], [], []];
  hands[seat] = mine.slice();
  const cards = shuffle(unseen.slice(), random);
  others.forEach((i) => {
    hands[i] = cards.splice(0, seen.counts[i]);
  });
  return hands;
};

/** The rest of the round, everybody playing sensibly. Returns the tricks taken. */
const playOut = (hands, cards, turn, bids, taken) => {
  const held = hands.map((hand) => hand.slice());
  const tricks = taken.slice();
  let trick = cards.slice();
  let seat = turn;
  while (held[seat].length) {
    const card = sensible(legalCards(held[seat], trick), trick, tricks[seat] < bids[seat]);
    held[seat].splice(held[seat].indexOf(card), 1);
    trick.push({ seat, card });
    if (trick.length === SEATS) {
      seat = trick[winning(trick)].seat;
      tricks[seat] += 1;
      trick = [];
    } else {
      seat = after(seat);
    }
  }
  return tricks;
};

/** Hard: plays the round out on imagined deals and takes the bid that scores best. */
const hardBid = (seen, seat, random) => {
  const took = [];
  const leader = after(seen.dealer);
  for (let n = 0; n < BID_DEALS; n += 1) {
    const hands = imagine(seen, seat, random);
    const bids = seen.bids.map((bid, i) => (i === seat ? HAND : bid === null ? bidFor(strength(hands[i])) : bid));
    took.push(playOut(hands, [], leader, bids, [0, 0, 0, 0])[seat]);
  }
  let best = 1;
  let bestValue = -Infinity;
  for (let bid = 1; bid <= HAND; bid += 1) {
    const value = took.reduce((sum, tricks) => sum + roundScore(bid, tricks), 0);
    if (value > bestValue) {
      best = bid;
      bestValue = value;
    }
  }
  return best;
};

/** Hard: tries every legal card on the same imagined deals. */
const hardCard = (seen, seat, random) => {
  const legal = seen.legal;
  if (legal.length === 1) return legal[0];
  const deals = Math.min(MAX_DEALS, Math.ceil(PLAYOUTS / legal.length));
  const value = legal.map(() => 0);
  for (let n = 0; n < deals; n += 1) {
    const hands = imagine(seen, seat, random);
    legal.forEach((card, at) => {
      const held = hands.map((hand) => hand.slice());
      held[seat].splice(held[seat].indexOf(card), 1);
      const trick = seen.trick.cards.concat([{ seat, card }]);
      const taken = seen.tricks.slice();
      let turn = after(seat);
      let cards = trick;
      if (trick.length === SEATS) {
        turn = trick[winning(trick)].seat;
        taken[turn] += 1;
        cards = [];
      }
      const tricks = playOut(held, cards, turn, seen.bids, taken);
      // Its own score first; making the others miss counts a little.
      value[at] += tricks.reduce((sum, t, i) => sum + roundScore(seen.bids[i], t) * (i === seat ? 1 : -0.25), 0);
    });
  }
  let best = 0;
  for (let at = 1; at < legal.length; at += 1) if (value[at] > value[best]) best = at;
  return legal[best];
};

/** `seen` is this seat's own view, so no computer player can look at another hand. */
const bot = (seen, seat, level, random) => {
  if (seen.phase === "bid") {
    const hand = seen.hands[seat];
    if (level === "hard") return { type: "bid", bid: hardBid(seen, seat, random) };
    if (level === "easy") {
      // Counts only aces and kings, and is often one off.
      const big = hand.filter((card) => rankOf(card) >= 11).length;
      return { type: "bid", bid: Math.max(1, Math.min(8, big + Math.floor(random() * 3) - 1)) };
    }
    return { type: "bid", bid: bidFor(strength(hand)) };
  }
  if (level === "hard") return { type: "card", card: hardCard(seen, seat, random) };
  if (level === "easy") return { type: "card", card: seen.legal[Math.floor(random() * seen.legal.length)] };
  return { type: "card", card: sensible(seen.legal, seen.trick.cards, seen.tricks[seat] < seen.bids[seat]) };
};

const auto = (match) => (match.phase === "roundEnd" ? { after: AUTO_NEXT_MS, move: { type: "next" } } : null);

const scores = (match) => match.totals.slice();

const result = (match) => {
  if (match.phase !== "over") return null;
  const best = Math.max.apply(null, match.totals);
  const winners = [0, 1, 2, 3].filter((i) => match.totals[i] === best);
  const out = { winner: winners.length === 1 ? winners[0] : null, reason: "points", scores: scores(match) };
  if (winners.length > 1) out.winners = winners;
  return out;
};

// -------------------------------------------------------------- saved matches

const isCard = (card) => isInt(card, 0, DECK - 1);
const isPlay = (c) => Boolean(c) && isInt(c.seat, 0, SEATS - 1) && isCard(c.card);
const plain = (c) => ({ seat: c.seat, card: c.card });

/** Could a round have ended with this score? */
const isScore = (value) => {
  if (!Number.isInteger(value)) return false;
  if (value < 0) return value % 10 === 0 && value >= -HAND * 10;
  const bid = Math.floor(value / 10);
  return bid >= 1 && bid + (value % 10) <= HAND;
};

/**
 * A saved match, checked by playing its round again: every card once, every
 * play in turn and allowed, and the tricks, turn and scores that follow.
 */
const load = (saved) => {
  if (!saved || typeof saved !== "object") return null;
  const m = saved;
  if (!isInt(m.seq, 0, Number.MAX_SAFE_INTEGER) || !PHASES.includes(m.phase)) return null;
  if (m.rounds !== ROUNDS || !isInt(m.round, 1, ROUNDS) || !isInt(m.dealer, 0, SEATS - 1)) return null;
  const done = m.phase === "roundEnd" || m.phase === "over";
  if (m.phase === "over" && m.round !== ROUNDS) return null;
  if (m.phase === "roundEnd" && m.round === ROUNDS) return null;

  if (!four(m.hands) || !m.hands.every((hand) => Array.isArray(hand) && hand.every(isCard))) return null;
  if (!Array.isArray(m.played) || m.played.length % SEATS !== 0 || !m.played.every(isPlay)) return null;
  const current = m.trick && m.trick.cards;
  if (!Array.isArray(current) || current.length >= SEATS || !current.every(isPlay)) return null;
  const all = m.played.concat(current);
  const cards = all.map((c) => c.card);
  m.hands.forEach((hand) => cards.push.apply(cards, hand));
  if (cards.length !== DECK || new Set(cards).size !== DECK) return null;

  const held = m.hands.map((hand, seat) => hand.concat(all.filter((c) => c.seat === seat).map((c) => c.card)));
  if (!held.every((hand) => hand.length === HAND && fair(hand))) return null;

  if (!four(m.bids) || !m.bids.every((bid) => bid === null || isInt(bid, 1, HAND))) return null;
  const first = after(m.dealer);
  const tricks = [0, 0, 0, 0];
  let leader = first;
  let trick = [];
  let lastTrick = null;
  let turn = first;
  for (let i = 0; i < all.length; i += 1) {
    const c = all[i];
    if (c.seat !== turn || !legalCards(held[c.seat], trick).includes(c.card)) return null;
    held[c.seat] = held[c.seat].filter((card) => card !== c.card);
    trick.push(plain(c));
    turn = after(turn);
    if (trick.length === SEATS) {
      leader = trick[winning(trick)].seat;
      turn = leader;
      tricks[leader] += 1;
      lastTrick = { winner: leader, cards: trick };
      trick = [];
    }
  }

  if (m.phase === "bid") {
    if (all.length) return null;
    let bidder = first;
    let count = 0;
    while (count < SEATS && m.bids[bidder] !== null) {
      bidder = after(bidder);
      count += 1;
    }
    if (count === SEATS || m.bids.filter((bid) => bid !== null).length !== count) return null;
    turn = bidder;
  } else {
    if (m.bids.some((bid) => bid === null)) return null;
    if (done !== (m.played.length === DECK)) return null;
    if (done) turn = null;
  }
  if (m.turn !== turn || m.trick.leader !== leader) return null;

  const rounds = done ? m.round : m.round - 1;
  if (!Array.isArray(m.history) || m.history.length !== rounds) return null;
  if (!m.history.every((points) => four(points) && points.every(isScore))) return null;
  if (done && !m.history[rounds - 1].every((points, i) => points === roundScore(m.bids[i], tricks[i]))) return null;
  const totals = [0, 1, 2, 3].map((i) => m.history.reduce((sum, points) => sum + points[i], 0));
  if (!four(m.totals) || !m.totals.every((total, i) => total === totals[i])) return null;

  return {
    seq: m.seq,
    round: m.round,
    rounds: ROUNDS,
    dealer: m.dealer,
    totals,
    history: clone(m.history),
    phase: m.phase,
    turn,
    hands: m.hands.map((hand) => hand.slice().sort(ascending)),
    bids: m.bids.slice(),
    tricks,
    trick: { leader, cards: trick },
    lastTrick,
    played: m.played.map(plain),
  };
};

const callbreakGame = {
  key: "callbreak",
  title: "Call Break",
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

module.exports = { callbreakGame, legalCards, roundScore, suitOf, rankOf, ROUNDS, AUTO_NEXT_MS };
