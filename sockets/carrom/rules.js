// The rules of carrom: what a shot is worth and who plays next.
//
// Identical copies, like ./physics.js:
//   server/sockets/carrom/rules.js, web/src/pages/carrom/lib/rules.js,
//   expo-connect-app/src/lib/carrom/rules.js
//
// Two ways to play:
//   classic  Nine pieces each, white plays first. Clear yours before the other
//            player does. The queen has to be pocketed and covered (one of your
//            own pieces in the same shot or the next one) before anybody may
//            pocket their last piece.
//   points   Every piece is for both: black 10, white 20, the queen 50 (covered
//            by any piece). First to 160 wins.
// In both, pocketing something of yours gives another turn, and a striker in a
// pocket costs a piece and the turn.
// eslint-disable-next-line strict -- this file also runs in Node
"use strict";

const { PIECE_COUNT, kindOf, openingPieces, returnSpot, shotProblem, simulate } = require("./physics");

const VARIANTS = ["classic", "points"];
const VALUES = { b: 10, w: 20, q: 50 };
const POINTS_TO_WIN = 160;
const QUEEN = 0;
const QUEEN_BONUS = 3;

const other = (seat) => 1 - seat;

/**
 * A table: what is on the board and whose turn it is.
 *   pieces  19 entries, [x, y] or null when it is down (see physics.js)
 *   got     for each seat, the pieces that count for it, in the order they fell
 *   queen   { at: 'board' | 'held' | 'covered', seat }; held: covered by the next shot or lost
 *   colors  which colour each seat has (classic); white plays first in both games
 */
const newTable = (variant, colors) => ({
  variant: VARIANTS.includes(variant) ? variant : "classic",
  colors: colors && colors[0] === "b" ? ["b", "w"] : ["w", "b"],
  pieces: openingPieces(),
  got: [[], []],
  queen: { at: "board", seat: null },
  turn: colors && colors[0] === "b" ? 1 : 0,
  shots: 0,
});

// Object.assign instead of {...table}: for that the website's build adds an
// import, and a file with an import loses its module.exports. So no object
// spread in the files the website shares, and no array unpacking either
// (const [x, y] = spot): old browsers need the same kind of help for it.
const copyTable = (table) =>
  Object.assign({}, table, {
    colors: table.colors.slice(),
    pieces: table.pieces.map((spot) => (spot ? [spot[0], spot[1]] : null)),
    got: table.got.map((list) => list.slice()),
    queen: Object.assign({}, table.queen),
  });

const leftOf = (table, color) => {
  let left = 0;
  for (let id = 1; id < PIECE_COUNT; id += 1) if (table.pieces[id] && kindOf(id) === color) left += 1;
  return left;
};

/** classic: pieces a seat has pocketed; points: its points. */
const scoreOf = (table, seat) => {
  if (table.variant === "classic") return table.got[seat].filter((id) => id !== QUEEN).length;
  return table.got[seat].reduce((sum, id) => sum + VALUES[kindOf(id)], 0);
};

/**
 * Plays a shot for the seat whose turn it is.
 *
 * Returns { error } or { table, outcome, sim }. The outcome says what to tell
 * the players:
 *   potted    pieces that fell, in order
 *   striker   the striker fell too
 *   returned  [{ id, x, y }] pieces that were put back, and where
 *   queen     null | 'held' | 'covered' | 'returned'
 *   foul      null | 'striker' | 'queen_first' (the last piece before the queen)
 *   again     the same player shoots again
 *   winner    null or a seat, with `reason` ('cleared' | 'gift' | 'points') and `points`
 */
const playShot = (before, shot, options) => {
  const seat = before.turn;
  const error = shotProblem(before.pieces, seat, shot);
  if (error) return { error };
  const sim = simulate(before.pieces, shot, seat, options);
  const table = copyTable(before);
  table.pieces = sim.pieces.map((spot) => (spot ? [spot[0], spot[1]] : null));
  table.shots += 1;
  const outcome = {
    potted: sim.potted,
    striker: sim.striker,
    returned: [],
    queen: null,
    foul: null,
    again: false,
    winner: null,
    reason: null,
    points: 0,
  };
  const putBack = (id) => {
    for (const list of table.got) {
      const at = list.indexOf(id);
      if (at >= 0) list.splice(at, 1);
    }
    const spot = returnSpot(table.pieces);
    const x = spot[0];
    const y = spot[1];
    table.pieces[id] = [x, y];
    outcome.returned.push({ id, x, y });
    if (id === QUEEN) {
      table.queen = { at: "board", seat: null };
      outcome.queen = "returned";
    }
  };
  /** The newest piece this seat had before this shot. The queen stays once it is covered. */
  const earlierPiece = () => {
    const list = before.got[seat].filter((id) => id !== QUEEN && !table.pieces[id]);
    return list.length ? list[list.length - 1] : null;
  };

  const queenFell = sim.potted.includes(QUEEN);
  const queenHeld = before.queen.at === "held" && before.queen.seat === seat;
  const fell = sim.potted.filter((id) => id !== QUEEN);
  const cover = () => {
    table.queen = { at: "covered", seat };
    if (!table.got[seat].includes(QUEEN)) table.got[seat].push(QUEEN);
    outcome.queen = "covered";
  };

  if (table.variant === "points") {
    if (sim.striker) {
      outcome.foul = "striker";
      const penalty = earlierPiece();
      if (queenFell || queenHeld) putBack(QUEEN);
      fell.forEach(putBack);
      if (penalty !== null) putBack(penalty);
    } else {
      fell.forEach((id) => table.got[seat].push(id));
      const piecesLeft = leftOf(table, "w") + leftOf(table, "b");
      if (queenFell || queenHeld) {
        // With nothing left to cover it, the queen counts by herself.
        if (fell.length || piecesLeft === 0) cover();
        else if (queenFell) {
          table.queen = { at: "held", seat };
          outcome.queen = "held";
        } else putBack(QUEEN);
      }
      outcome.again = fell.length > 0 || outcome.queen === "held" || outcome.queen === "covered";
      if (scoreOf(table, seat) >= POINTS_TO_WIN) {
        outcome.winner = seat;
        outcome.reason = "points";
        outcome.points = scoreOf(table, seat);
      }
    }
  } else {
    const mine = fell.filter((id) => kindOf(id) === table.colors[seat]);
    const theirs = fell.filter((id) => kindOf(id) !== table.colors[seat]);
    theirs.forEach((id) => table.got[other(seat)].push(id));
    if (sim.striker) {
      outcome.foul = "striker";
      const penalty = earlierPiece();
      if (queenFell || queenHeld) putBack(QUEEN);
      mine.forEach(putBack);
      if (penalty !== null) putBack(penalty);
    } else {
      mine.forEach((id) => table.got[seat].push(id));
      if (queenFell || queenHeld) {
        if (mine.length) cover();
        else if (queenFell && before.got[seat].length) {
          table.queen = { at: "held", seat };
          outcome.queen = "held";
        } else putBack(QUEEN); // not covered, or taken before any piece of your own
      }
      outcome.again = mine.length > 0 || outcome.queen === "held";
    }
    // Nobody's last piece goes down before the queen is covered.
    if (table.queen.at !== "covered") {
      if (mine.length && leftOf(table, table.colors[seat]) === 0) {
        outcome.foul = outcome.foul || "queen_first";
        outcome.again = false;
        putBack(mine[mine.length - 1]);
      }
      if (theirs.length && leftOf(table, table.colors[other(seat)]) === 0) {
        outcome.foul = outcome.foul || "queen_first";
        outcome.again = false;
        putBack(theirs[theirs.length - 1]);
      }
      // The turn is over, so a queen that still waits for its cover goes back.
      if (!outcome.again && table.queen.at === "held") putBack(QUEEN);
    } else {
      const cleared = [seat, other(seat)].find((one) => leftOf(table, table.colors[one]) === 0);
      if (cleared !== undefined) {
        outcome.winner = cleared;
        outcome.reason = cleared === seat ? "cleared" : "gift";
        outcome.points = leftOf(table, table.colors[other(cleared)]) + (table.queen.seat === cleared ? QUEEN_BONUS : 0);
      }
    }
  }

  if (outcome.winner !== null) outcome.again = false;
  else if (!outcome.again) table.turn = other(seat);
  return { table, outcome, sim };
};

module.exports = { VARIANTS, VALUES, POINTS_TO_WIN, QUEEN, QUEEN_BONUS, newTable, copyTable, leftOf, scoreOf, playShot };
