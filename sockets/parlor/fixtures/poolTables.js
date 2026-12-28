// Shared by the pool tests: a seeded random, and tables set up by hand.
"use strict";

const P = require("../poolPhysics");

const seeded = (seed) => {
  let state = (seed % 2147483646) + 1;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
};

/** 16 balls from { id: [x, y] }; the others are down. */
const balls = (spots) => {
  const out = new Array(P.BALLS).fill(null);
  Object.keys(spots).forEach((id) => {
    out[id] = spots[id].slice();
  });
  return out;
};

/** A match as the host keeps it, with the balls put where the test wants them. */
const table = (spots, over) =>
  Object.assign(
    { seq: 5, balls: balls(spots), breaker: 0, turn: 0, phase: "play", groups: [null, null], inHand: null, shots: 3, winner: null, reason: null },
    over || {},
  );

/** A shot from the cue ball toward (x, y). */
const toward = (from, x, y, power, more) => {
  const dx = x - from[0];
  const dy = y - from[1];
  const m = P.MAX_AIM / Math.max(Math.abs(dx), Math.abs(dy), 1);
  return Object.assign({ type: "shot", dx: Math.round(dx * m), dy: Math.round(dy * m), power, top: 0, side: 0 }, more || {});
};

/** Any shot at all from anywhere: nothing about it has to make sense. */
const anyShot = (random) => {
  let dx = 0;
  let dy = 0;
  while (dx * dx + dy * dy < 10000) {
    dx = Math.round((random() - 0.5) * 20000);
    dy = Math.round((random() - 0.5) * 20000);
  }
  return {
    dx,
    dy,
    power: 1 + Math.floor(random() * 1000),
    top: Math.floor(random() * 201) - 100,
    side: Math.floor(random() * 201) - 100,
  };
};

/** Shot after shot on one table, the cue ball put back when it falls. */
const shootAround = (seed, count, visit) => {
  const random = seeded(seed);
  let at = P.rack(random);
  for (let k = 0; k < count; k += 1) {
    if (at.filter(Boolean).length < 6) at = P.rack(random);
    if (!at[0]) {
      const spot = P.nearestPlace(at, 100 + random() * 1800, 100 + random() * 800, "table");
      at[0] = [spot.x, spot.y];
    }
    let shot = anyShot(random);
    if (k % 3 === 0) {
      // At a ball, so that there is plenty of touching.
      const other = at.slice(1).filter(Boolean)[0];
      shot = Object.assign(shot, toward(at[0], other[0], other[1], shot.power));
      delete shot.type;
      shot.top = 0;
    }
    at = visit(at, shot, k);
  }
};

module.exports = { seeded, balls, table, toward, anyShot, shootAround };
