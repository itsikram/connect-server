// Boards made by hand for the carrom tests: a few pieces in a row in front of a
// pocket, so that a shot straight at them does exactly what a test needs.
const { BASE_Y, PIECE_COUNT, POCKETS, SIZE, kindOf, wholeAim } = require("../physics");
const { copyTable, newTable } = require("../rules");

/** A shot so soft that it reaches nothing: the turn just passes. */
const miss = (seat) => ({ x: 500, dx: 0, dy: seat === 0 ? -10000 : 10000, power: 100 });

const round3 = (value) => Math.round(value * 1000) / 1000; // like a board after a shot

// Beside the way of the shots below, for pieces that only have to be there.
const PARKED = [];
for (let line = 0; line < 3; line += 1) for (let k = 0; k < 6; k += 1) PARKED.push([480 + k * 56, 430 + line * 56]);

/**
 * A table where the seat on turn can shoot from the middle of its line straight
 * at the pocket on its far left (`shoot` below).
 *   row    ids in the way, the first one nearest to the pocket
 *   other  further ids on the board, out of the way
 *   got    ids each seat has; `queen` as in rules.js
 */
const tableWith = ({ variant, colors, turn = 0, row = [], other = [], got = [[], []], queen } = {}) => {
  const table = copyTable(newTable(variant, colors));
  const [px, py] = POCKETS[turn === 0 ? 0 : 2];
  const awayX = 500 - px;
  const awayY = BASE_Y[turn] - py;
  const length = Math.sqrt(awayX * awayX + awayY * awayY);
  table.pieces = new Array(PIECE_COUNT).fill(null);
  row.forEach((id, k) => {
    const back = 75 + 50 * k;
    table.pieces[id] = [round3(px + (awayX / length) * back), round3(py + (awayY / length) * back)];
  });
  other.forEach((id, k) => {
    const [x, y] = PARKED[k];
    table.pieces[id] = turn === 0 ? [x, y] : [SIZE - x, SIZE - y];
  });
  table.got = got.map((list) => [...list]);
  table.queen = queen || { at: "board", seat: null };
  table.turn = turn;
  return table;
};

/** The shot for a table of tableWith: SOFT takes the first of a row, FIRM two of them, HARD the striker falls too. */
const SOFT = 395;
const FIRM = 550;
const HARD = 1000;
const shoot = (seat, power) => {
  const [px, py] = POCKETS[seat === 0 ? 0 : 2];
  return { x: 500, ...wholeAim(seat, px - 500, py - BASE_Y[seat]), power };
};

const ids = (color) => Array.from({ length: PIECE_COUNT }, (_, id) => id).filter((id) => kindOf(id) === color);
const WHITE = ids("w");
const BLACK = ids("b");

/** Repeatable "random" numbers from 0 to 1. */
const seeded = (seed) => {
  let value = seed;
  return () => {
    value = (value * 1103515245 + 12345) % 2147483648;
    return value / 2147483648;
  };
};

module.exports = { BLACK, FIRM, HARD, SOFT, WHITE, miss, seeded, shoot, tableWith };
