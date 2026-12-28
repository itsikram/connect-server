"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { callbreakGame: game, legalCards } = require("./callbreak");

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const copy = (value) => JSON.parse(JSON.stringify(value));
const suit = (card) => Math.floor(card / 13);
const rank = (card) => card % 13;
// "AS" -> card number, so that examples read like cards.
const c = (name) => "SHCD".indexOf(name.slice(-1)) * 13 + "23456789TJQKA".indexOf(name[0]);
const hand = (names) => names.split(" ").map(c);
const table = (names) => (names ? names.split(" ").map((n, seat) => ({ seat, card: c(n) })) : []);

/** The rules written a second time, to check the game's own. */
const allowed = (cards, trick) => {
  if (!trick.length) return cards;
  const led = suit(trick[0].card);
  const highest = (s) => Math.max(-1, ...trick.filter((t) => suit(t.card) === s).map((t) => rank(t.card)));
  const following = cards.filter((card) => suit(card) === led);
  if (following.length) {
    const trumped = led !== 0 && highest(0) >= 0;
    const over = following.filter((card) => rank(card) > highest(led));
    return !trumped && over.length ? over : following;
  }
  const over = cards.filter((card) => suit(card) === 0 && rank(card) > highest(0));
  return over.length ? over : cards;
};
const winnerOf = (trick) => {
  const trumps = trick.filter((t) => suit(t.card) === 0);
  const pool = trumps.length ? trumps : trick.filter((t) => suit(t.card) === suit(trick[0].card));
  return pool.reduce((best, t) => (rank(t.card) > rank(best.card) ? t : best)).seat;
};

const playMatch = (random, levels, gameRound = 1) => {
  let match = game.create({}, random, gameRound);
  let steps = 0;
  const totals = [0, 0, 0, 0];
  let dealer = match.dealer;
  let rounds = 0;
  let trick = [];
  let taken = [0, 0, 0, 0];
  let loads = 0;
  while (!game.result(match)) {
    assert.ok((steps += 1) <= 5 * 57, "the match must finish");
    if ((loads += 1) % 17 === 0) assert.deepEqual(game.load(copy(match)), match);
    if (match.phase === "roundEnd") {
      assert.equal(game.actor(match), null);
      assert.equal(game.auto(match).after, 12000);
      match = game.move(match, null, { type: "next" }, random).match;
      dealer = (dealer + 1) % 4;
      assert.equal(match.dealer, dealer);
      assert.equal(match.turn, (dealer + 1) % 4);
      continue;
    }
    const seat = game.actor(match);
    const seen = game.view(match, [seat]);
    seen.hands.forEach((h, i) => assert.equal(h === null, i !== seat));
    const before = copy(seen);
    const wanted = game.bot(seen, seat, levels[seat], random);
    assert.deepEqual(seen, before, "a computer player changes nothing");
    if (match.phase === "bid") {
      assert.equal(wanted.type, "bid");
      assert.ok(Number.isInteger(wanted.bid) && wanted.bid >= 1 && wanted.bid <= 13);
    } else {
      assert.equal(wanted.type, "card");
      const legal = allowed(match.hands[seat], trick);
      assert.deepEqual(seen.legal, legal);
      assert.ok(legal.includes(wanted.card), "only legal cards");
      trick.push({ seat, card: wanted.card });
    }
    const played = game.move(match, seat, wanted, random);
    assert.equal(played.error, undefined);
    match = played.match;
    if (trick.length === 4) {
      const winner = winnerOf(trick);
      assert.equal(played.event.trickWon, winner);
      taken[winner] += 1;
      trick = [];
    }
    if (played.event.roundOver) {
      assert.equal(taken.reduce((a, b) => a + b), 13);
      const points = match.bids.map((bid, i) => (taken[i] >= bid ? bid * 10 + (taken[i] - bid) : -bid * 10));
      assert.deepEqual(match.history[rounds], points);
      points.forEach((p, i) => (totals[i] += p));
      assert.ok(points.every(Number.isInteger));
      rounds += 1;
      taken = [0, 0, 0, 0];
    }
  }
  assert.equal(rounds, 5);
  assert.deepEqual(game.scores(match), totals);
  assert.deepEqual(game.load(copy(match)), match);
  const best = Math.max(...totals);
  const winners = [0, 1, 2, 3].filter((i) => totals[i] === best);
  const result = game.result(match);
  assert.equal(result.winner, winners.length === 1 ? winners[0] : null);
  if (winners.length > 1) assert.deepEqual(result.winners, winners);
  return totals;
};

test("the deal: 13 sorted cards each, every card once, no hopeless hand", () => {
  const random = seeded(1);
  for (let i = 0; i < 3000; i += 1) {
    const match = game.create({}, random, 1 + (i % 6));
    assert.equal(new Set(match.hands.flat()).size, 52);
    match.hands.forEach((h) => {
      assert.equal(h.length, 13);
      assert.deepEqual(h, h.slice().sort((a, b) => a - b));
      assert.ok(h.some((card) => suit(card) === 0), "a spade");
      assert.ok(h.some((card) => rank(card) >= 9), "a J, Q, K or A");
    });
    assert.equal(match.turn, (match.dealer + 1) % 4);
    assert.equal(match.dealer, (3 + (i % 6)) % 4);
  }
});

test("which cards may be played", () => {
  const check = (mine, trick, expected) =>
    assert.deepEqual(legalCards(hand(mine), table(trick)), expected ? hand(expected) : [], `${mine} on ${trick}`);
  check("2H AS 9C", "", "2H AS 9C");
  check("2H KH 3S", "TH", "KH");
  check("2H 5H 3S", "TH", "2H 5H");
  // Already trumped: any card of the led suit will do.
  check("2H KH 3S", "TH 4S", "2H KH");
  check("2S 9S AH", "TS", "2S 9S");
  check("2S KS AH", "TS", "KS");
  // Without the led suit: a higher trump if there is one.
  check("2S 9S AD", "TH", "2S 9S");
  check("2S 9S AD", "TH 5S", "9S");
  check("2S 4S AD", "TH 5S", "2S 4S AD");
  check("AD KC", "TH", "AD KC");
});

test("only legal moves", () => {
  const random = seeded(4);
  let match = game.create({}, random, 1);
  const seat = match.turn;
  const other = (seat + 1) % 4;
  [null, {}, { type: "card", card: match.hands[seat][0] }, { type: "next" }].forEach((w) =>
    assert.ok(game.move(match, seat, w, random).error),
  );
  [0, 14, -1, 2.5, "3", null, undefined].forEach((bid) =>
    assert.ok(game.move(match, seat, { type: "bid", bid }, random).error, String(bid)),
  );
  assert.ok(game.move(match, other, { type: "bid", bid: 2 }, random).error);
  for (let i = 0; i < 4; i += 1) match = game.move(match, match.turn, { type: "bid", bid: 2 }, random).match;
  assert.equal(match.phase, "play");
  assert.equal(match.turn, seat);
  assert.ok(game.move(match, seat, { type: "bid", bid: 2 }, random).error);
  assert.ok(game.move(match, seat, { type: "card", card: match.hands[other][0] }, random).error);
  assert.ok(game.move(match, seat, { type: "card", card: "0" }, random).error);
  assert.ok(game.move(match, other, { type: "card", card: match.hands[other][0] }, random).error);
});

test("a view shows nothing of the other hands, however they lie", () => {
  const random = seeded(6);
  let match = game.create({}, random, 1);
  let checked = 0;
  while (!game.result(match)) {
    if (match.phase === "roundEnd") {
      match = game.move(match, null, { type: "next" }, random).match;
      continue;
    }
    [[0], [2], [], [1, 3]].forEach((seats) => {
      // The hidden cards dealt differently among the hidden hands.
      const other = copy(match);
      const hidden = [0, 1, 2, 3].filter((i) => !seats.includes(i));
      const cards = hidden.flatMap((i) => other.hands[i]).sort(() => random() - 0.5);
      hidden.forEach((i) => (other.hands[i] = cards.splice(0, match.hands[i].length).sort((a, b) => a - b)));
      assert.deepEqual(game.view(other, seats), game.view(match, seats));
      const seen = game.view(match, seats);
      if (!seats.includes(match.turn)) assert.deepEqual(seen.legal, []);
      checked += 1;
    });
    const seat = match.turn;
    match = game.move(match, seat, game.bot(game.view(match, [seat]), seat, "medium", random), random).match;
  }
  assert.ok(checked > 1000);
});

test("saved matches that make no sense are refused", () => {
  const random = seeded(8);
  const play = (m) => game.move(m, m.turn, game.bot(game.view(m, [m.turn]), m.turn, "medium", random), random).match;
  const start = game.create({}, random, 1);
  const bidding = play(play(start));
  let middle = bidding;
  for (let i = 0; i < 2 + 9; i += 1) middle = play(middle);
  let ended = middle;
  while (ended.phase === "play") ended = play(ended);
  [start, bidding, middle, ended].forEach((m) => assert.deepEqual(game.load(copy(m)), m));
  assert.equal(middle.trick.cards.length, 1);
  assert.equal(ended.phase, "roundEnd");

  [null, undefined, 4, "x", [], {}].forEach((value) => assert.equal(game.load(value), null));
  const broken = (from, change) => {
    const m = copy(from);
    change(m);
    assert.equal(game.load(m), null, change.toString());
  };
  broken(start, (m) => (m.hands[0][0] = m.hands[1][0]));
  broken(start, (m) => m.hands[0].pop());
  broken(start, (m) => (m.hands[0][0] = 52));
  broken(start, (m) => (m.hands[0][0] = "3"));
  broken(start, (m) => (m.hands[0][0] = null));
  broken(start, (m) => (m.hands = [m.hands.flat(), [], [], []]));
  broken(start, (m) => (m.turn = (m.turn + 1) % 4));
  broken(start, (m) => (m.dealer = 4));
  broken(start, (m) => (m.phase = "play"));
  broken(start, (m) => (m.phase = "over"));
  broken(start, (m) => (m.rounds = 3));
  broken(start, (m) => (m.round = 0));
  broken(start, (m) => (m.round = 2));
  broken(start, (m) => (m.totals = [10, 0, 0, 0]));
  broken(start, (m) => (m.trick = null));
  broken(bidding, (m) => (m.bids = [3, null, 3, null]));
  broken(bidding, (m) => (m.bids[m.turn] = 14));
  broken(middle, (m) => (m.bids[0] = null));
  broken(middle, (m) => (m.played[0].seat = (m.played[0].seat + 1) % 4));
  broken(middle, (m) => (m.played[1] = m.played[0]));
  broken(middle, (m) => m.played.pop());
  broken(middle, (m) => (m.trick.leader = (m.trick.leader + 1) % 4));
  broken(middle, (m) => (m.turn = (m.turn + 1) % 4));
  broken(ended, (m) => (m.history = []));
  broken(ended, (m) => (m.history[0][0] += 10));
  broken(ended, (m) => (m.totals[1] += 1));
});

test("thousands of computer matches: legal cards only, correct tenths", () => {
  const random = seeded(12);
  for (let i = 0; i < 2000; i += 1) {
    playMatch(random, [0, 1, 2, 3].map((seat) => ((i + seat) % 2 ? "easy" : "medium")), 1 + (i % 4));
  }
});

test("matches with the hard computer finish the same way", () => {
  const random = seeded(13);
  for (let i = 0; i < 24; i += 1) playMatch(random, ["hard", "medium", "hard", "easy"]);
});

test("each level beats the one below", () => {
  const random = seeded(14);
  const average = (level, against, matches) => {
    let mine = 0;
    let theirs = 0;
    for (let i = 0; i < matches; i += 1) {
      const levels = [against, against, against, against];
      levels[i % 4] = level;
      const totals = playMatch(random, levels, 1 + (i % 4));
      totals.forEach((t, seat) => {
        if (seat === i % 4) mine += t / matches / 10;
        else theirs += t / matches / 30;
      });
    }
    return { mine, theirs };
  };
  const medium = average("medium", "easy", 200);
  const hard = average("hard", "medium", 100);
  console.log("points per match", { mediumAgainstEasy: medium, hardAgainstMedium: hard });
  assert.ok(medium.mine > medium.theirs + 2);
  assert.ok(hard.mine > hard.theirs + 1);
});

test("the hard computer thinks quickly", () => {
  const random = seeded(15);
  let match = game.create({}, random, 1);
  let worst = 0;
  while (match.phase !== "roundEnd") {
    const seat = match.turn;
    const started = process.hrtime.bigint();
    const wanted = game.bot(game.view(match, [seat]), seat, "hard", random);
    worst = Math.max(worst, Number(process.hrtime.bigint() - started) / 1e6);
    match = game.move(match, seat, wanted, random).match;
  }
  console.log("slowest hard move (ms)", worst.toFixed(1));
  assert.ok(worst < 500);
});
