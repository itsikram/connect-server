// The computer player is written in the website (web/src/pages/parlor/lib), so
// it is tested from here when that folder sits beside the server, as in the
// worktrees. It plays with the website's copies of the rules and the physics.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { seeded, table } = require("./fixtures/poolTables");

const LIB = path.join(__dirname, "../../../web/src/pages/parlor/lib");
const skip = fs.existsSync(path.join(LIB, "poolBot.js")) ? false : "the website is not here";
const { poolGame, playShot } = skip ? {} : require(path.join(LIB, "pool"));
const B = skip ? {} : require(path.join(LIB, "poolBot"));

/** One game between two levels; every move has to be legal. */
const game = (levels, seed, round, stats) => {
  const random = seeded(seed);
  let match = poolGame.create({}, random, round);
  let turns = 0;
  while (match.phase !== "over") {
    assert.ok(turns < 300, `game ${seed} does not end`);
    const before = JSON.stringify(match);
    const move = B.chooseMove(poolGame.view(match), levels[match.turn], random);
    assert.equal(JSON.stringify(match), before, "thinking changes nothing");
    const played = poolGame.move(match, match.turn, move, random);
    assert.equal(played.error, undefined, `${played.error}: ${JSON.stringify(move)}`);
    if (played.event.type === "shot") {
      stats.shots += 1;
      if (played.event.foul) stats.fouls += 1;
    }
    match = played.match;
    assert.ok(poolGame.load(JSON.parse(JSON.stringify(match))), "the match can be saved and loaded");
    turns += 1;
  }
  stats.turns += turns;
  return match;
};

const series = (a, b, games, stats) => {
  let wins = 0;
  for (let k = 0; k < games; k += 1) {
    // Each level breaks as often as the other.
    const levels = k % 4 < 2 ? [a, b] : [b, a];
    const match = game(levels, 500 + k * 41, k + 1, stats);
    if (levels[match.winner] === a) wins += 1;
  }
  return wins;
};

test("thousands of turns between computers: every move legal, every game ends", { skip }, () => {
  const stats = { turns: 0, shots: 0, fouls: 0 };
  series("easy", "easy", 40, stats);
  series("medium", "medium", 40, stats);
  series("hard", "hard", 20, stats);
  series("medium", "easy", 20, stats);
  assert.ok(stats.turns > 2000, `${stats.turns} turns`);
  assert.ok(stats.fouls < stats.shots * 0.4, `${stats.fouls} fouls in ${stats.shots} shots`);
});

test("hard beats easy clearly, and each level beats the one below", { skip }, () => {
  const stats = { turns: 0, shots: 0, fouls: 0 };
  assert.ok(series("hard", "easy", 40, stats) >= 34);
  assert.ok(series("hard", "medium", 40, stats) >= 26);
  assert.ok(series("medium", "easy", 40, stats) >= 28);
});

test("the 8 is always called, also on a shot that only tries to reach it", { skip }, () => {
  const match = table(
    { 0: [200, 500], 8: [1800, 500], 9: [1000, 440], 10: [1000, 500], 11: [1000, 560] },
    { groups: ["solid", "stripe"] },
  );
  for (const level of ["easy", "medium", "hard"]) {
    const move = B.chooseMove(poolGame.view(match), level, seeded(3));
    assert.ok(move.call >= 0 && move.call < 6);
    assert.equal(playShot(match, move).error, undefined);
  }
});

test("with the cue ball in hand it puts it where it can go", { skip }, () => {
  for (const inHand of ["table", "head"]) {
    const match = table({ 1: [500, 500], 8: [1000, 500], 9: [300, 300] }, { inHand });
    for (const level of ["easy", "medium", "hard"]) {
      const move = B.chooseMove(poolGame.view(match), level, seeded(4));
      assert.equal(playShot(match, move).error, undefined, `${level} ${inHand}`);
      assert.ok(Number.isInteger(move.x) && Number.isInteger(move.y));
      if (inHand === "head") assert.ok(move.x <= 500);
    }
  }
});

test("after a weak break it takes the table or racks again", { skip }, () => {
  const match = Object.assign(poolGame.create({}, seeded(4), 1), { phase: "choose" });
  for (const level of ["easy", "medium", "hard"]) {
    const move = B.chooseMove(poolGame.view(match), level, seeded(5));
    assert.equal(move.type, "choose");
    assert.equal(poolGame.move(match, match.turn, move, seeded(6)).error, undefined);
  }
});

test("thinking in slices gives the same move, and can be called off", { skip }, async () => {
  const match = poolGame.create({}, seeded(7), 1);
  const played = poolGame.move(match, 0, B.chooseMove(match, "medium", seeded(8)), seeded(9)).match;
  const view = poolGame.view(played.phase === "choose" ? { ...played, phase: "play" } : played);
  const now = B.chooseMove(view, "hard", seeded(10));
  let clock = 0;
  const sliced = B.thinkAhead(view, "hard", { random: seeded(10), now: () => (clock += 4) });
  assert.deepEqual(await sliced.promise, now);
  const off = B.thinkAhead(view, "hard", { random: seeded(10) });
  off.cancel();
  assert.equal(await off.promise, null);
});
