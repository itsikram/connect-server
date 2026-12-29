"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { policeGame: game, POINTS } = require("./police");

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const copy = (value) => JSON.parse(JSON.stringify(value));
const suspectsOf = (match) => [0, 1, 2, 3].filter((i) => i !== match.police && i !== match.babu);

/** Plays a whole match with the computer in every seat, checking each step. */
const playMatch = (random, rounds, levels) => {
  let match = game.create({ rounds }, random);
  let steps = 0;
  const expected = [0, 0, 0, 0];
  while (!game.result(match)) {
    assert.ok((steps += 1) <= rounds * 2, "the match must finish");
    const loaded = game.load(copy(match));
    assert.deepEqual(loaded, match);
    if (match.phase === "reveal") {
      assert.equal(game.actor(match), null);
      const wait = game.auto(match);
      assert.equal(wait.after, 7000);
      match = game.move(match, null, wait.move, random).match;
      continue;
    }
    const seat = game.actor(match);
    const seen = game.view(match, [seat]);
    const wanted = game.bot(seen, seat, levels[seat], random);
    assert.equal(wanted.type, "guess");
    assert.ok(suspectsOf(match).includes(wanted.seat), "a guess names a hidden player");
    const before = copy(match);
    const played = game.move(match, seat, wanted, random);
    assert.equal(played.error, undefined);
    assert.deepEqual(match, before, "move leaves its input alone");
    const correct = before.chits[wanted.seat] === "chor";
    before.chits.forEach((chit, i) => {
      const earned = chit === "police" ? (correct ? 800 : 0) : chit === "chor" ? (correct ? 0 : 400) : POINTS[chit];
      expected[i] += earned;
    });
    match = played.match;
  }
  assert.deepEqual(game.scores(match), expected);
  assert.equal(match.history.length, rounds);
  const best = Math.max(...expected);
  const winners = [0, 1, 2, 3].filter((i) => expected[i] === best);
  const result = game.result(match);
  assert.equal(result.winner, winners.length === 1 ? winners[0] : null);
  if (winners.length > 1) assert.deepEqual(result.winners, winners);
  else assert.equal(result.winners, undefined);
  assert.deepEqual(game.load(copy(match)), match);
  return result;
};

test("points and options", () => {
  assert.deepEqual(POINTS, { babu: 1000, police: 800, dakat: 600, chor: 400 });
  assert.deepEqual(game.options({ rounds: 10 }), { rounds: 10 });
  assert.deepEqual(game.options({ rounds: 20 }), { rounds: 20 });
  [undefined, null, {}, { rounds: 7 }, { rounds: "10" }].forEach((raw) =>
    assert.deepEqual(game.options(raw), { rounds: 5 }),
  );
});

test("a right and a wrong guess", () => {
  const match = game.create({ rounds: 5 }, seeded(1));
  const chor = match.chits.indexOf("chor");
  const dakat = match.chits.indexOf("dakat");
  const right = game.move(match, match.police, { type: "guess", seat: chor }, seeded(2)).match;
  assert.equal(right.totals[match.police], 800);
  assert.equal(right.totals[chor], 0);
  assert.equal(right.totals[dakat], 600);
  assert.equal(right.totals[match.babu], 1000);
  const wrong = game.move(match, match.police, { type: "guess", seat: dakat }, seeded(2)).match;
  assert.equal(wrong.totals[match.police], 0);
  assert.equal(wrong.totals[chor], 400);
  assert.equal(wrong.totals[dakat], 600);
});

test("only legal moves", () => {
  const match = game.create({ rounds: 5 }, seeded(3));
  const [first] = suspectsOf(match);
  const bad = [
    null,
    {},
    { type: "next" },
    { type: "guess" },
    { type: "guess", seat: match.police },
    { type: "guess", seat: match.babu },
    { type: "guess", seat: 4 },
    { type: "guess", seat: -1 },
    { type: "guess", seat: String(first) },
    { type: "guess", seat: 1.5 },
  ];
  bad.forEach((wanted) => assert.ok(game.move(match, match.police, wanted, seeded(1)).error, JSON.stringify(wanted)));
  assert.ok(game.move(match, match.babu, { type: "guess", seat: first }, seeded(1)).error);
  assert.equal(game.anyone(match, { type: "next" }), false);
  const reveal = game.move(match, match.police, { type: "guess", seat: first }, seeded(1)).match;
  assert.ok(game.move(reveal, reveal.police, { type: "guess", seat: first }, seeded(1)).error);
  assert.equal(game.anyone(reveal, { type: "next" }), true);
});

test("the view hides the two unnamed chits until the guess", () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const match = game.create({ rounds: 5 }, seeded(seed));
    const [a, b] = suspectsOf(match);
    const swapped = copy(match);
    [swapped.chits[a], swapped.chits[b]] = [swapped.chits[b], swapped.chits[a]];
    // Nobody but the two themselves can tell the two apart.
    [[], [match.police], [match.babu]].forEach((seats) => {
      assert.deepEqual(game.view(match, seats), game.view(swapped, seats));
      const seen = game.view(match, seats);
      assert.equal(seen.chits[a], null);
      assert.equal(seen.chits[b], null);
      assert.equal(seen.chits[match.police], "police");
      assert.equal(seen.chits[match.babu], "babu");
      assert.doesNotMatch(JSON.stringify(seen), /chor|dakat/);
    });
    const own = game.view(match, [a]);
    assert.equal(own.chits[a], match.chits[a]);
    assert.equal(own.chits[b], null);
  }
});

test("saved matches that make no sense are refused", () => {
  const random = seeded(9);
  const start = game.create({ rounds: 5 }, random);
  const reveal = game.move(start, start.police, { type: "guess", seat: suspectsOf(start)[0] }, random).match;
  const second = game.move(reveal, null, { type: "next" }, random).match;
  [start, reveal, second].forEach((m) => assert.deepEqual(game.load(copy(m)), m));
  assert.equal(game.load(Object.assign(copy(start), { junk: 1 })).junk, undefined);
  const broken = (from, change) => {
    const m = copy(from);
    change(m);
    assert.equal(game.load(m), null, change.toString());
  };
  [null, undefined, 4, "x", [], {}].forEach((value) => assert.equal(game.load(value), null));
  broken(start, (m) => (m.chits = ["babu", "babu", "police", "chor"]));
  broken(start, (m) => (m.chits = ["babu", "police", "chor"]));
  broken(start, (m) => m.chits.push("chor"));
  broken(start, (m) => (m.police = m.babu));
  broken(start, (m) => (m.phase = "shout"));
  broken(start, (m) => (m.phase = "over"));
  broken(start, (m) => (m.rounds = 7));
  broken(start, (m) => (m.round = 6));
  broken(start, (m) => (m.seq = -1));
  broken(start, (m) => (m.totals = [1, 0, 0, 0]));
  broken(start, (m) => (m.history = [[1000, 800, 600, 0]]));
  broken(reveal, (m) => (m.history[0] = [1000, 1000, 600, 0]));
  broken(reveal, (m) => (m.totals[0] += 100));
  broken(reveal, (m) => (m.last = null));
  broken(reveal, (m) => (m.last.correct = !m.last.correct));
  broken(reveal, (m) => (m.last.guess = m.last.police));
  broken(reveal, (m) => (m.last.chits = ["chor", "chor", "chor", "chor"]));
  broken(second, (m) => (m.history = []));
});

test("thousands of computer matches always finish with correct scores", () => {
  const random = seeded(11);
  const levels = ["easy", "medium", "hard"];
  for (let i = 0; i < 3000; i += 1) {
    playMatch(
      random,
      [5, 10, 20][i % 3],
      [0, 1, 2, 3].map((seat) => levels[(i + seat) % 3]),
    );
  }
});

test("the levels choose differently, and better ones win more", () => {
  const match = game.create({ rounds: 5 }, seeded(21));
  const [a, b] = suspectsOf(match);
  const seen = game.view(match, [match.police]);
  seen.totals[a] = 3000;
  seen.totals[b] = 1000;
  const share = (level) => {
    const random = seeded(5);
    let ahead = 0;
    for (let i = 0; i < 2000; i += 1) if (game.bot(seen, match.police, level, random).seat === a) ahead += 1;
    return ahead / 2000;
  };
  assert.ok(Math.abs(share("easy") - 0.5) < 0.05);
  assert.ok(Math.abs(share("medium") - 0.75) < 0.05);
  assert.equal(share("hard"), 1);

  // One seat of the given level against three that toss a coin.
  const wins = (level) => {
    const random = seeded(31);
    let total = 0;
    for (let i = 0; i < 40000; i += 1) {
      const levels = ["easy", "easy", "easy", "easy"];
      levels[i % 4] = level;
      let m = game.create({ rounds: 5 }, random);
      while (!game.result(m)) {
        if (m.phase === "reveal") m = game.move(m, null, { type: "next" }, random).match;
        else {
          const seat = m.police;
          m = game.move(m, seat, game.bot(game.view(m, [seat]), seat, levels[seat], random), random).match;
        }
      }
      const result = game.result(m);
      const winners = result.winners || [result.winner];
      if (winners.includes(i % 4)) total += 1 / winners.length;
    }
    return total / 40000;
  };
  const easy = wins("easy");
  const medium = wins("medium");
  const hard = wins("hard");
  console.log("police win share", { easy, medium, hard });
  assert.ok(medium > easy);
  assert.ok(hard > medium);
});
