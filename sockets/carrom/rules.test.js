const test = require("node:test");
const assert = require("node:assert/strict");
const { PIECE_COUNT, PIECE_R, SIZE, nearestFree, wholeAim, BASE_Y } = require("./physics");
const { POINTS_TO_WIN, leftOf, newTable, playShot, scoreOf } = require("./rules");
const { BLACK, FIRM, HARD, SOFT, WHITE, miss, seeded, shoot, tableWith } = require("./fixtures/tables");

/** Plays a shot at the row of a hand-made table and checks what fell, so a rule is never tested by accident. */
const play = (table, power, fell) => {
  const result = playShot(table, power ? shoot(table.turn, power) : miss(table.turn), { record: false });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.outcome.potted, fell);
  assert.equal(result.outcome.striker, power === HARD);
  return result;
};
const without = (list, ...gone) => list.filter((id) => !gone.includes(id));

/** Every piece lies on the board, touches nothing, or counts for exactly one player. */
const assertComplete = (table) => {
  for (let id = 0; id < PIECE_COUNT; id += 1) {
    const counted = table.got.flat().filter((one) => one === id).length;
    const spot = table.pieces[id];
    if (!spot) {
      assert.equal(counted, id === 0 && table.queen.at === "held" ? 0 : 1, `piece ${id} is lost`);
      continue;
    }
    assert.equal(counted, 0, `piece ${id} is on the board and counted`);
    for (let other = id + 1; other < PIECE_COUNT; other += 1) {
      const next = table.pieces[other];
      if (!next) continue;
      const gap = Math.sqrt((spot[0] - next[0]) ** 2 + (spot[1] - next[1]) ** 2);
      assert.ok(gap > PIECE_R * 2 - 0.05, `pieces ${id} and ${other} overlap`);
    }
  }
};

test("white plays first, whichever seat it has", () => {
  for (const variant of ["classic", "points"]) {
    assert.equal(newTable(variant, ["w", "b"]).turn, 0);
    assert.equal(newTable(variant, ["b", "w"]).turn, 1);
  }
  const table = newTable("nonsense", null);
  assert.deepEqual([table.variant, table.colors], ["classic", ["w", "b"]]);
  assert.deepEqual([leftOf(table, "w"), leftOf(table, "b")], [9, 9]);
});

test("a shot that isn't allowed changes nothing", () => {
  const table = newTable("classic");
  assert.deepEqual(playShot(table, { x: 1, dx: 0, dy: -10000, power: 500 }), { error: "bad_place" });
  assert.equal(table.shots, 0);
});

test("pocketing nothing passes the turn, and the table handed in stays as it was", () => {
  const table = tableWith({ row: [1], other: [0, 10] });
  const before = JSON.stringify(table);
  const { table: after, outcome } = play(table, 0, []);
  assert.equal(after.turn, 1);
  assert.equal(after.shots, 1);
  assert.equal(outcome.again, false);
  assert.equal(outcome.foul, null);
  assert.deepEqual(after.pieces, table.pieces);
  assert.equal(JSON.stringify(table), before);
});

// ------------------------------------------------------------------- classic

test("classic: your own piece counts and gives another turn", () => {
  for (const turn of [0, 1]) {
    // Both ends of the board, white at one and black at the other.
    const id = turn === 0 ? 1 : 10;
    const { table, outcome } = play(tableWith({ turn, row: [id], other: [0, 2, 11] }), SOFT, [id]);
    assert.equal(outcome.again, true);
    assert.equal(table.turn, turn);
    assert.deepEqual(table.got[turn], [id]);
    assert.deepEqual([scoreOf(table, turn), scoreOf(table, 1 - turn)], [1, 0]);
  }
});

test("classic: a piece of the other colour counts for the other player and ends the turn", () => {
  const { table, outcome } = play(tableWith({ row: [10], other: [0, 1, 11] }), SOFT, [10]);
  assert.deepEqual(table.got, [[], [10]]);
  assert.equal(outcome.again, false);
  assert.equal(outcome.foul, null);
  assert.equal(table.turn, 1);
});

test("classic: one of each in one shot counts for both and gives another turn", () => {
  const { table, outcome } = play(tableWith({ row: [10, 1], other: [0, 2, 11] }), FIRM, [10, 1]);
  assert.deepEqual(table.got, [[1], [10]]);
  assert.equal(outcome.again, true);
});

test("classic: a pocketed striker costs what just fell, one earlier piece and the turn", () => {
  const { table, outcome } = play(tableWith({ row: [1], other: [0, 2, 10], got: [[3, 4], [11]] }), HARD, [1]);
  assert.equal(outcome.foul, "striker");
  assert.equal(outcome.again, false);
  assert.deepEqual(outcome.returned.map((piece) => piece.id), [1, 4]);
  assert.deepEqual(table.got, [[3], [11]]);
  assert.equal(table.turn, 1);
  // They lie free on the board, where the outcome says.
  outcome.returned.forEach(({ id, x, y }) => assert.deepEqual(table.pieces[id], [x, y]));
  const [one, four] = [table.pieces[1], table.pieces[4]];
  assert.ok(Math.hypot(one[0] - four[0], one[1] - four[1]) >= PIECE_R * 2);
});

test("classic: a pocketed striker keeps the other player's piece down, and costs only the turn when there is nothing to pay with", () => {
  const theirs = play(tableWith({ row: [10], other: [0, 1, 11] }), HARD, [10]);
  assert.deepEqual(theirs.table.got, [[], [10]]);
  assert.deepEqual(theirs.outcome.returned, []);
  const alone = play(tableWith({ other: [0, 1, 11] }), HARD, []);
  assert.equal(alone.outcome.foul, "striker");
  assert.deepEqual(alone.outcome.returned, []);
  assert.equal(alone.table.turn, 1);
});

test("classic: the queen is held, then covered by the next shot", () => {
  const first = play(tableWith({ row: [0, 1], other: [2, 10], got: [[3], []] }), SOFT, [0]);
  assert.deepEqual(first.table.queen, { at: "held", seat: 0 });
  assert.equal(first.outcome.queen, "held");
  assert.equal(first.outcome.again, true);
  assert.deepEqual(first.table.got, [[3], []]); // she doesn't count yet

  const held = tableWith({ row: [1], other: [2, 10], got: [[3], []], queen: { at: "held", seat: 0 } });
  const second = play(held, SOFT, [1]);
  assert.deepEqual(second.table.queen, { at: "covered", seat: 0 });
  assert.equal(second.outcome.queen, "covered");
  assert.equal(second.outcome.again, true);
  assert.deepEqual(second.table.got, [[3, 1, 0], []]);
  assert.equal(scoreOf(second.table, 0), 2); // the tray counts pieces, not the queen
});

test("classic: queen and an own piece in one shot cover her at once, even as the first pieces of the game", () => {
  const { table, outcome } = play(tableWith({ row: [0, 1], other: [2, 10] }), FIRM, [0, 1]);
  assert.equal(outcome.queen, "covered");
  assert.equal(outcome.again, true);
  assert.deepEqual(table.queen, { at: "covered", seat: 0 });
});

test("classic: a queen that is not covered goes back, and the turn with her", () => {
  const queen = { at: "held", seat: 0 };
  for (const [row, power, fell] of [[[], 0, []], [[10], SOFT, [10]]]) {
    const { table, outcome } = play(tableWith({ row, other: [1, 2, 11], got: [[3], []], queen }), power, fell);
    assert.equal(outcome.queen, "returned");
    assert.deepEqual(outcome.returned.map((piece) => piece.id), [0]);
    assert.deepEqual(table.queen, { at: "board", seat: null });
    assert.ok(table.pieces[0]);
    assert.equal(table.turn, 1);
  }
});

test("classic: taking the queen before any piece of your own doesn't count", () => {
  const { table, outcome } = play(tableWith({ row: [0], other: [1, 10] }), SOFT, [0]);
  assert.equal(outcome.queen, "returned");
  assert.equal(outcome.again, false);
  assert.deepEqual(table.pieces[0], [SIZE / 2, SIZE / 2]);
  assert.equal(table.turn, 1);
});

test("classic: a pocketed striker loses a queen that still had to be covered, but not a covered one", () => {
  const held = play(tableWith({ row: [1], other: [2, 10], got: [[3], []], queen: { at: "held", seat: 0 } }), HARD, [1]);
  assert.deepEqual(held.outcome.returned.map((piece) => piece.id), [0, 1, 3]);
  assert.deepEqual(held.table.got, [[], []]);
  assert.equal(held.table.queen.at, "board");

  const together = play(tableWith({ row: [0, 1], other: [2, 10], got: [[3], []] }), HARD, [0, 1]);
  assert.deepEqual(together.outcome.returned.map((piece) => piece.id), [0, 1, 3]);

  const covered = play(tableWith({ other: [2, 10], got: [[3, 0], []], queen: { at: "covered", seat: 0 } }), HARD, []);
  assert.deepEqual(covered.outcome.returned.map((piece) => piece.id), [3]);
  assert.deepEqual(covered.table.got, [[0], []]);
  assert.deepEqual(covered.table.queen, { at: "covered", seat: 0 });
});

test("classic: your last piece comes back while the queen is on the board", () => {
  const eight = without(WHITE, 1);
  const { table, outcome } = play(tableWith({ row: [1], other: [0, 10], got: [eight, []] }), SOFT, [1]);
  assert.equal(outcome.foul, "queen_first");
  assert.equal(outcome.again, false);
  assert.equal(outcome.winner, null);
  assert.deepEqual(outcome.returned.map((piece) => piece.id), [1]);
  assert.deepEqual(table.got[0], eight);
  assert.equal(table.turn, 1);

  // Of the last two in one shot, only one comes back.
  const seven = without(WHITE, 1, 2);
  const two = play(tableWith({ row: [1, 2], other: [0, 10], got: [seven, []] }), FIRM, [1, 2]);
  assert.equal(two.outcome.foul, "queen_first");
  assert.deepEqual(two.table.got[0], [...seven, 1]);
});

test("classic: the other player's last piece comes back too while the queen isn't covered", () => {
  const eight = without(BLACK, 10);
  const board = play(tableWith({ row: [10], other: [0, 1], got: [[2], eight] }), SOFT, [10]);
  assert.equal(board.outcome.foul, "queen_first");
  assert.equal(board.outcome.winner, null);
  assert.deepEqual(board.table.got, [[2], eight]);
  assert.equal(board.table.turn, 1);

  // The same with the queen in the same shot: she was not covered either.
  const both = play(tableWith({ row: [0, 10], other: [1], got: [[2], eight] }), FIRM, [0, 10]);
  assert.equal(both.outcome.foul, "queen_first");
  assert.deepEqual(both.outcome.returned.map((piece) => piece.id), [10, 0]);
  assert.equal(both.outcome.queen, "returned");
  assert.equal(both.table.turn, 1);

  // And with the striker down as well.
  const foul = play(tableWith({ row: [10], other: [0, 1], got: [[2], eight] }), HARD, [10]);
  assert.equal(foul.outcome.foul, "striker");
  assert.deepEqual(foul.outcome.returned.map((piece) => piece.id), [2, 10]);
  assert.equal(foul.outcome.winner, null);
});

test("classic: clearing your pieces wins, with a bonus for the queen", () => {
  const eight = without(WHITE, 1);
  const left = [10, 11, 12, 13];
  const got = [[...eight, 0], without(BLACK, ...left)];
  const mine = play(tableWith({ row: [1], other: left, got, queen: { at: "covered", seat: 0 } }), SOFT, [1]);
  assert.deepEqual([mine.outcome.winner, mine.outcome.reason, mine.outcome.points], [0, "cleared", 4 + 3]);
  assert.equal(mine.outcome.again, false);
  assertComplete(mine.table);

  const theirs = tableWith({ row: [1], other: left, got: [eight, [...got[1], 0]], queen: { at: "covered", seat: 1 } });
  assert.equal(play(theirs, SOFT, [1]).outcome.points, 4);

  // The last piece may cover the queen itself: held before, or in the same shot.
  const held = tableWith({ row: [1], other: left, got: [eight, got[1]], queen: { at: "held", seat: 0 } });
  assert.deepEqual([play(held, SOFT, [1]).outcome.winner, play(held, SOFT, [1]).outcome.points], [0, 7]);
  const together = tableWith({ row: [0, 1], other: left, got: [eight, got[1]] });
  assert.equal(play(together, FIRM, [0, 1]).outcome.reason, "cleared");
});

test("classic: pocketing the other player's last piece gives them the game", () => {
  const eight = without(BLACK, 10);
  const table = { row: [10], other: [1, 2, 3], got: [without(WHITE, 1, 2, 3), [...eight, 0]], queen: { at: "covered", seat: 1 } };
  const gift = play(tableWith(table), SOFT, [10]);
  assert.deepEqual([gift.outcome.winner, gift.outcome.reason, gift.outcome.points], [1, "gift", 3 + 3]);
  // Also when the striker falls with it: a piece more is left to count then.
  const foul = play(tableWith(table), HARD, [10]);
  assert.deepEqual([foul.outcome.winner, foul.outcome.reason, foul.outcome.points], [1, "gift", 4 + 3]);
});

test("classic: your last piece doesn't win when the striker falls with it", () => {
  const table = tableWith({ row: [1], other: [10], got: [[...without(WHITE, 1), 0], []], queen: { at: "covered", seat: 0 } });
  const { table: after, outcome } = play(table, HARD, [1]);
  assert.equal(outcome.winner, null);
  assert.equal(leftOf(after, "w"), 2);
  assert.equal(after.turn, 1);
});

// -------------------------------------------------------------------- points

test("points: every piece counts for whoever pockets it, black 10 and white 20", () => {
  const black = play(tableWith({ variant: "points", row: [10], other: [0, 1, 11] }), SOFT, [10]);
  assert.equal(scoreOf(black.table, 0), 10);
  assert.equal(black.outcome.again, true);
  const both = play(tableWith({ variant: "points", row: [10, 1], other: [0, 2, 11] }), FIRM, [10, 1]);
  assert.equal(scoreOf(both.table, 0), 30);
  assert.equal(both.table.turn, 0);
  assert.equal(play(tableWith({ variant: "points", other: [0, 1] }), 0, []).table.turn, 1);
});

test("points: a pocketed striker gives back everything of the shot and one earlier piece", () => {
  const table = tableWith({ variant: "points", row: [10, 1], other: [0, 2], got: [[3, 11], []] });
  const { table: after, outcome } = play(table, HARD, [10, 1]);
  assert.equal(outcome.foul, "striker");
  assert.deepEqual(outcome.returned.map((piece) => piece.id), [10, 1, 11]);
  assert.deepEqual(after.got, [[3], []]);
  assert.equal(after.turn, 1);
});

test("points: the queen counts 50 once any piece covers her", () => {
  const first = play(tableWith({ variant: "points", row: [0, 1], other: [2, 10] }), SOFT, [0]);
  assert.deepEqual(first.table.queen, { at: "held", seat: 0 }); // no piece of your own needed before
  assert.equal(scoreOf(first.table, 0), 0);
  assert.equal(first.outcome.again, true);

  const queen = { at: "held", seat: 0 };
  const covered = play(tableWith({ variant: "points", row: [10], other: [1], queen }), SOFT, [10]);
  assert.equal(covered.outcome.queen, "covered");
  assert.equal(scoreOf(covered.table, 0), 60);

  const missed = play(tableWith({ variant: "points", other: [1, 10], queen }), 0, []);
  assert.equal(missed.outcome.queen, "returned");
  assert.ok(missed.table.pieces[0]);
  assert.equal(missed.table.turn, 1);

  const together = play(tableWith({ variant: "points", row: [0, 1], other: [2, 10] }), FIRM, [0, 1]);
  assert.equal(scoreOf(together.table, 0), 70);

  const foul = play(tableWith({ variant: "points", other: [1, 10], got: [[2], []], queen }), HARD, []);
  assert.deepEqual(foul.outcome.returned.map((piece) => piece.id), [0, 2]);

  const kept = tableWith({ variant: "points", other: [1, 10], got: [[2, 0], []], queen: { at: "covered", seat: 0 } });
  assert.deepEqual(play(kept, HARD, []).table.got, [[0], []]);
});

test("points: the first to 160 wins, and not before", () => {
  assert.equal(POINTS_TO_WIN, 160);
  const seven = WHITE.slice(2);
  const nearly = play(tableWith({ variant: "points", row: [10], other: [0, 1, 11], got: [seven, []] }), SOFT, [10]);
  assert.equal(scoreOf(nearly.table, 0), 150);
  assert.equal(nearly.outcome.winner, null);
  const there = play(tableWith({ variant: "points", row: [1], other: [0, 2, 11], got: [seven, []] }), SOFT, [1]);
  assert.deepEqual([there.outcome.winner, there.outcome.reason, there.outcome.points], [0, "points", 160]);
  assert.equal(there.outcome.again, false);

  // A queen that isn't covered yet doesn't win.
  const held = play(tableWith({ variant: "points", row: [0], other: [1, 10], got: [seven, []] }), SOFT, [0]);
  assert.equal(held.outcome.winner, null);
  assert.equal(held.outcome.queen, "held");
});

test("points: the queen as the last piece counts by herself", () => {
  // 140 against 130, and only the queen is left.
  const got = [WHITE.slice(0, 7), [...WHITE.slice(7), ...BLACK]];
  const { table, outcome } = play(tableWith({ variant: "points", row: [0], got }), SOFT, [0]);
  assert.equal(outcome.queen, "covered");
  assert.deepEqual([outcome.winner, outcome.points], [0, 190]);
  assertComplete(table);
});

// --------------------------------------------------------------------- games

test("whole games: no piece is ever lost, doubled or put on top of another, and every game ends", () => {
  const random = seeded(4711);
  for (const variant of ["classic", "points"]) {
    let table = newTable(variant, random() < 0.5 ? ["w", "b"] : ["b", "w"]);
    let ended = false;
    for (let k = 0; k < 700 && !ended; k += 1) {
      const seat = table.turn;
      const x = nearestFree(table.pieces, seat, 204 + Math.floor(random() * 592));
      const live = table.pieces.filter(Boolean);
      const aimAt = live[Math.floor(random() * live.length)];
      const aim = wholeAim(seat, aimAt[0] - x + (random() - 0.5) * 40, aimAt[1] - BASE_Y[seat]);
      const { table: after, outcome, error } = playShot(table, { x, ...aim, power: 300 + Math.floor(random() * 700) }, { record: false });
      assert.equal(error, undefined);
      assertComplete(after);
      assert.equal(after.shots, table.shots + 1);
      if (outcome.winner !== null) ended = true;
      else assert.equal(after.turn, outcome.again ? seat : 1 - seat);
      table = after;
    }
    assert.ok(ended, `${variant} never ended`);
  }
});
