// How carrom pieces slide, bounce and fall into a pocket.
//
// The same file runs in three places and has to stay identical in all of them:
//   server/sockets/carrom/physics.js             decides what a shot did
//   web/src/pages/carrom/lib/physics.js          shows it
//   expo-connect-app/src/lib/carrom/physics.js   shows it, and decides in nearby games
//
// A shot is sent as four whole numbers and every device works out the rest by
// itself. That only holds while all of them get exactly the same answer, so
// this file uses nothing but + - * / and Math.sqrt, which every JavaScript
// engine rounds the same way. No Math.sin, cos, atan2, hypot, pow or exp here.
//
// The board is 1000 by 1000, x to the right and y down. Seat 0 sits at the
// bottom, seat 1 at the top. Pieces 0..18: the queen, nine white, nine black.
// eslint-disable-next-line strict -- this file also runs in Node
"use strict";

const SIZE = 1000;
const PIECE_R = 22;
const STRIKER_R = 28;
const POCKET_R = 36;
const PIECE_COUNT = 19;
const STRIKER = 19; // the striker's index among the bodies of a shot

const POCKETS = [
  [POCKET_R, POCKET_R],
  [SIZE - POCKET_R, POCKET_R],
  [SIZE - POCKET_R, SIZE - POCKET_R],
  [POCKET_R, SIZE - POCKET_R],
];

const BASE_Y = [842, 158]; // where each seat's striker stands
const BASE_MIN_X = 204;
const BASE_MAX_X = 796;

const MAX_POWER = 1000;
const MAX_AIM = 10000;
const MIN_FORWARD = 0.05; // a shot goes away from the player, at least a little

const TOP_SPEED = 3500; // units per second at full power
const DRAG = 1050; // units per second lost every second: wood with powder on it
const STRIKER_MASS = 2.6; // a piece weighs 1
const BOUNCE_PIECE = 0.9;
const BOUNCE_WALL = 0.72;
const SOFT = 26; // touches slower than this don't bounce

const STEP = 1 / 240;
const MAX_STEPS = 240 * 12;
const TOUCHING = 0.01; // square units: nearer than this counts as touching
const RESTING = 2; // pieces that touch and close in slower than this lean on each other
const MAX_TOUCHES = 80; // in one step; the opening shot needs the most
const SAMPLE_EVERY = 8; // steps between two points of a recorded path

const kindOf = (id) => (id === 0 ? "q" : id < 10 ? "w" : "b");
const round3 = (value) => Math.round(value * 1000) / 1000;

const HALF_ROOT_3 = Math.sqrt(3) / 2;
/** Spots of a honeycomb around the centre, nearest ring first. */
const honeycomb = (rings, spacing) => {
  const spots = [[SIZE / 2, SIZE / 2]];
  const corners = [
    [1, 0],
    [0.5, HALF_ROOT_3],
    [-0.5, HALF_ROOT_3],
    [-1, 0],
    [-0.5, -HALF_ROOT_3],
    [0.5, -HALF_ROOT_3],
  ];
  for (let ring = 1; ring <= rings; ring += 1) {
    for (let side = 0; side < 6; side += 1) {
      const from = corners[side];
      const to = corners[(side + 1) % 6];
      for (let k = 0; k < ring; k += 1) {
        const x = from[0] * (ring - k) + to[0] * k;
        const y = from[1] * (ring - k) + to[1] * k;
        spots.push([round3(SIZE / 2 + x * spacing), round3(SIZE / 2 + y * spacing)]);
      }
    }
  }
  return spots;
};

/** The pieces before the first shot: the queen in the middle, colours in turn around it. */
const openingPieces = () => {
  const spots = honeycomb(2, PIECE_R * 2 + 0.4);
  const pieces = new Array(PIECE_COUNT).fill(null);
  pieces[0] = spots[0];
  let white = 1;
  let black = 10;
  for (let i = 1; i < spots.length; i += 1) {
    if (i % 2 === 1) pieces[white++] = spots[i];
    else pieces[black++] = spots[i];
  }
  return pieces.map((spot) => [spot[0], spot[1]]);
};

const RETURN_SPOTS = honeycomb(5, PIECE_R * 2 + 0.6);
/** Where a piece that comes back is put: the free spot nearest the centre. */
const returnSpot = (pieces) => {
  const reach = PIECE_R * 2;
  for (const place of RETURN_SPOTS) {
    const x = place[0];
    const y = place[1];
    let free = true;
    for (const spot of pieces) {
      if (!spot) continue;
      const dx = spot[0] - x;
      const dy = spot[1] - y;
      if (dx * dx + dy * dy < reach * reach) {
        free = false;
        break;
      }
    }
    if (free) return [x, y];
  }
  return [SIZE / 2, SIZE / 2];
};

/** Can the striker stand at x without touching a piece? */
const isFree = (pieces, seat, x) => {
  const reach = PIECE_R + STRIKER_R;
  const y = BASE_Y[seat];
  for (const spot of pieces) {
    if (!spot) continue;
    const dx = spot[0] - x;
    const dy = spot[1] - y;
    if (dx * dx + dy * dy < reach * reach) return false;
  }
  return true;
};

/** The free place on the line nearest to x, or null when pieces cover all of it. */
const nearestFree = (pieces, seat, x) => {
  const want = Math.round(Math.max(BASE_MIN_X, Math.min(BASE_MAX_X, Number(x) || SIZE / 2)));
  for (let away = 0; away <= BASE_MAX_X - BASE_MIN_X; away += 1) {
    if (want - away >= BASE_MIN_X && isFree(pieces, seat, want - away)) return want - away;
    if (want + away <= BASE_MAX_X && isFree(pieces, seat, want + away)) return want + away;
  }
  return null;
};

const isWhole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

/**
 * A shot: { x, dx, dy, power }. x is the striker's place on the player's line,
 * (dx, dy) the direction on the board, power 1..1000. Returns what is wrong
 * with it, or null.
 */
const shotProblem = (pieces, seat, shot) => {
  if (!shot || typeof shot !== "object") return "bad_shot";
  if (!isWhole(shot.x, BASE_MIN_X, BASE_MAX_X)) return "bad_place";
  if (!isWhole(shot.power, 1, MAX_POWER)) return "bad_power";
  if (!isWhole(shot.dx, -MAX_AIM, MAX_AIM) || !isWhole(shot.dy, -MAX_AIM, MAX_AIM)) return "bad_aim";
  const length = Math.sqrt(shot.dx * shot.dx + shot.dy * shot.dy);
  if (length < 100) return "bad_aim";
  const forward = (seat === 0 ? -shot.dy : shot.dy) / length;
  if (forward < MIN_FORWARD) return "backwards";
  if (!isFree(pieces, seat, shot.x) && nearestFree(pieces, seat, shot.x) !== null) return "blocked";
  return null;
};

/** A direction as whole numbers, kept pointing away from the player. */
const wholeAim = (seat, dx, dy) => {
  const length = Math.sqrt(dx * dx + dy * dy);
  if (!(length > 0)) return null;
  let ux = dx / length;
  let uy = dy / length;
  const ahead = seat === 0 ? -1 : 1;
  const least = MIN_FORWARD + 0.01;
  if (uy * ahead < least) {
    uy = least * ahead;
    ux = (ux < 0 ? -1 : 1) * Math.sqrt(1 - least * least);
  }
  return { dx: Math.round(ux * MAX_AIM), dy: Math.round(uy * MAX_AIM) };
};

const speedOf = (power) => (TOP_SPEED * power) / MAX_POWER;

/**
 * Plays one shot out. `pieces` stays as it is.
 *
 * Returns { pieces, potted, striker, duration, tracks, events }:
 *   pieces   where everything came to rest (null: in a pocket)
 *   potted   the pieces that fell, in order; `striker` says whether it fell too
 *   duration in milliseconds
 *   tracks   for each body that moved: [t, x, y, t, x, y, ...], a path to follow
 *   events   what can be heard: { t, type: 'hit' | 'wall' | 'pocket', a, b, speed, x, y }
 * With record: false there are no tracks and events (the computer trying shots).
 */
const simulate = (pieces, shot, seat, options) => {
  const record = !(options && options.record === false);
  const count = PIECE_COUNT + 1;
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const vx = new Float64Array(count);
  const vy = new Float64Array(count);
  const on = new Uint8Array(count);
  for (let i = 0; i < PIECE_COUNT; i += 1) {
    const spot = pieces[i];
    if (!spot) continue;
    on[i] = 1;
    x[i] = spot[0];
    y[i] = spot[1];
  }
  const length = Math.sqrt(shot.dx * shot.dx + shot.dy * shot.dy);
  const speed = speedOf(shot.power);
  on[STRIKER] = 1;
  x[STRIKER] = shot.x;
  y[STRIKER] = BASE_Y[seat];
  vx[STRIKER] = (shot.dx / length) * speed;
  vy[STRIKER] = (shot.dy / length) * speed;

  const tracks = {};
  const events = [];
  const potted = [];
  let strikerIn = false;
  let time = 0; // seconds

  const mark = (i) => {
    if (!record) return;
    const t = time * 1000;
    const track = tracks[i] || (tracks[i] = []);
    const last = track.length - 3;
    // Two points at the same moment: only the later one counts.
    if (last >= 0 && t - track[last] < 0.5) {
      track[last + 1] = x[i];
      track[last + 2] = y[i];
      return;
    }
    track.push(t, x[i], y[i]);
  };
  const note = (type, a, b, hard, px, py) => {
    if (record) events.push({ t: time * 1000, type, a, b, speed: hard, x: px, y: py });
  };
  /** A body starts to move: its path begins where it stood. */
  const wake = (i) => {
    if (record && !tracks[i]) mark(i);
  };
  wake(STRIKER);

  let moving = [STRIKER];
  const refreshMoving = () => {
    const next = [];
    for (let i = 0; i < count; i += 1) if (on[i] && (vx[i] !== 0 || vy[i] !== 0)) next.push(i);
    moving = next;
  };

  /** Moves everything on for `dt` seconds and drops what passes over a pocket. */
  const advance = (dt) => {
    let fell = false;
    time += dt;
    for (let k = 0; k < moving.length; k += 1) {
      const i = moving[k];
      const x0 = x[i];
      const y0 = y[i];
      const mx = vx[i] * dt;
      const my = vy[i] * dt;
      x[i] = x0 + mx;
      y[i] = y0 + my;
      if ((x[i] > 140 && x[i] < SIZE - 140) || (y[i] > 140 && y[i] < SIZE - 140)) continue;
      const px = x[i] < SIZE / 2 ? POCKET_R : SIZE - POCKET_R;
      const py = y[i] < SIZE / 2 ? POCKET_R : SIZE - POCKET_R;
      // The nearest the middle of the piece came to the middle of the pocket.
      const moved = mx * mx + my * my;
      let along = moved > 0 ? ((px - x0) * mx + (py - y0) * my) / moved : 0;
      along = along < 0 ? 0 : along > 1 ? 1 : along;
      const ox = px - (x0 + mx * along);
      const oy = py - (y0 + my * along);
      if (ox * ox + oy * oy >= POCKET_R * POCKET_R) continue;
      const hard = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]);
      mark(i);
      x[i] = px;
      y[i] = py;
      vx[i] = 0;
      vy[i] = 0;
      on[i] = 0;
      fell = true;
      if (i === STRIKER) strikerIn = true;
      else potted.push(i);
      note("pocket", i, null, hard, px, py);
    }
    return fell;
  };

  const strike = (i, j) => {
    const px = x[j] - x[i];
    const py = y[j] - y[i];
    const gap = Math.sqrt(px * px + py * py) || 1;
    const nx = px / gap;
    const ny = py / gap;
    const closing = (vx[i] - vx[j]) * nx + (vy[i] - vy[j]) * ny;
    if (closing <= 0) return;
    const mi = i === STRIKER ? STRIKER_MASS : 1;
    const mj = j === STRIKER ? STRIKER_MASS : 1;
    const bounce = closing < SOFT ? 0 : BOUNCE_PIECE;
    const push = ((1 + bounce) * closing) / (1 / mi + 1 / mj);
    wake(i);
    wake(j);
    mark(i);
    mark(j);
    vx[i] -= (push / mi) * nx;
    vy[i] -= (push / mi) * ny;
    vx[j] += (push / mj) * nx;
    vy[j] += (push / mj) * ny;
    note("hit", i, j, closing, x[i] + (nx * gap) / 2, y[i] + (ny * gap) / 2);
  };

  let steps = 0;
  while (moving.length && steps < MAX_STEPS) {
    steps += 1;
    let left = STEP;
    let touches = 0;
    while (left > 0) {
      // What happens first in the time that is left?
      let first = left;
      let a = -1;
      let b = -1; // another body, or -2: a side wall, -3: the top or bottom wall
      let pushed = false; // pieces that already touch were pushed on: look again
      if (touches < MAX_TOUCHES) {
        for (let k = 0; k < moving.length; k += 1) {
          const i = moving[k];
          const ri = i === STRIKER ? STRIKER_R : PIECE_R;
          const xi = x[i];
          const yi = y[i];
          if (vx[i] !== 0) {
            const t = vx[i] < 0 ? (ri - xi) / vx[i] : (SIZE - ri - xi) / vx[i];
            if (t < first) {
              first = t > 0 ? t : 0;
              a = i;
              b = -2;
            }
          }
          if (vy[i] !== 0) {
            const t = vy[i] < 0 ? (ri - yi) / vy[i] : (SIZE - ri - yi) / vy[i];
            if (t < first) {
              first = t > 0 ? t : 0;
              a = i;
              b = -3;
            }
          }
          for (let j = 0; j < count; j += 1) {
            if (j === i || !on[j]) continue;
            // Two moving bodies are looked at once, from the lower one's side.
            if (j < i && (vx[j] !== 0 || vy[j] !== 0)) continue;
            const reach = ri + (j === STRIKER ? STRIKER_R : PIECE_R);
            const wx = vx[i] - vx[j];
            const wy = vy[i] - vy[j];
            const px = x[j] - xi;
            if ((px < 0 ? -px : px) - reach > (wx < 0 ? -wx : wx) * first) continue;
            const py = y[j] - yi;
            if ((py < 0 ? -py : py) - reach > (wy < 0 ? -wy : wy) * first) continue;
            const toward = px * wx + py * wy;
            if (toward <= 0) continue;
            const apart = px * px + py * py;
            const c = apart - reach * reach;
            if (c <= TOUCHING) {
              // Already touching: pushed on at once, unless they only lean on each other.
              if (toward * toward < RESTING * RESTING * apart) continue;
              strike(i, j);
              touches += 1;
              pushed = true;
              continue;
            }
            if (pushed) continue;
            const speed2 = wx * wx + wy * wy;
            const root = toward * toward - speed2 * c;
            if (root < 0) continue;
            const t = (toward - Math.sqrt(root)) / speed2;
            if (t < first) {
              first = t > 0 ? t : 0;
              a = i;
              b = j;
            }
          }
        }
        if (pushed) {
          refreshMoving();
          continue;
        }
      }
      const fell = advance(first);
      left -= first;
      if (a >= 0 && on[a]) {
        touches += 1;
        if (b === -2) {
          const hard = vx[a] < 0 ? -vx[a] : vx[a];
          mark(a);
          vx[a] = hard < SOFT ? 0 : -vx[a] * BOUNCE_WALL;
          note("wall", a, null, hard, x[a] < SIZE / 2 ? 0 : SIZE, y[a]);
        } else if (b === -3) {
          const hard = vy[a] < 0 ? -vy[a] : vy[a];
          mark(a);
          vy[a] = hard < SOFT ? 0 : -vy[a] * BOUNCE_WALL;
          note("wall", a, null, hard, x[a], y[a] < SIZE / 2 ? 0 : SIZE);
        } else if (on[b]) {
          strike(a, b);
        }
        refreshMoving();
      } else if (fell) refreshMoving();
      if (a < 0) break;
    }
    // The wood slows everything down.
    let stopped = false;
    for (let k = 0; k < moving.length; k += 1) {
      const i = moving[k];
      if (!on[i]) continue;
      const now = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]);
      const next = now - DRAG * STEP;
      if (next <= 0) {
        vx[i] = 0;
        vy[i] = 0;
        mark(i);
        stopped = true;
      } else {
        const keep = next / now;
        vx[i] *= keep;
        vy[i] *= keep;
        if (steps % SAMPLE_EVERY === 0) mark(i);
      }
    }
    if (stopped) refreshMoving();
  }
  for (let k = 0; k < moving.length; k += 1) if (on[moving[k]]) mark(moving[k]);

  // Pieces that ended pressed into each other are eased apart.
  const reach = PIECE_R * 2;
  for (let pass = 0; pass < 12; pass += 1) {
    let moved = false;
    for (let i = 0; i < PIECE_COUNT; i += 1) {
      if (!on[i]) continue;
      for (let j = i + 1; j < PIECE_COUNT; j += 1) {
        if (!on[j]) continue;
        const px = x[j] - x[i];
        const py = y[j] - y[i];
        const apart = px * px + py * py;
        if (apart >= reach * reach - 0.01) continue;
        const gap = Math.sqrt(apart);
        const nx = gap > 0 ? px / gap : 1;
        const ny = gap > 0 ? py / gap : 0;
        const each = (reach - gap) / 2 + 0.001;
        x[i] -= nx * each;
        y[i] -= ny * each;
        x[j] += nx * each;
        y[j] += ny * each;
        moved = true;
      }
      if (x[i] < PIECE_R) x[i] = PIECE_R;
      else if (x[i] > SIZE - PIECE_R) x[i] = SIZE - PIECE_R;
      if (y[i] < PIECE_R) y[i] = PIECE_R;
      else if (y[i] > SIZE - PIECE_R) y[i] = SIZE - PIECE_R;
    }
    if (!moved) break;
  }

  const rest = [];
  for (let i = 0; i < PIECE_COUNT; i += 1) rest.push(on[i] ? [round3(x[i]), round3(y[i])] : null);
  return { pieces: rest, potted, striker: strikerIn, duration: Math.round(time * 1000), tracks, events };
};

/** Where a body is at `t` milliseconds along its track. */
const placeAt = (track, t) => {
  const last = track.length - 3;
  if (t <= track[0]) return { x: track[1], y: track[2] };
  if (t >= track[last]) return { x: track[last + 1], y: track[last + 2] };
  let low = 0;
  let high = last / 3;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (track[middle * 3] <= t) low = middle;
    else high = middle;
  }
  const i = low * 3;
  const part = (t - track[i]) / (track[i + 3] - track[i] || 1);
  return { x: track[i + 1] + (track[i + 4] - track[i + 1]) * part, y: track[i + 2] + (track[i + 5] - track[i + 2]) * part };
};

/**
 * The first thing the striker would meet, for the line a player aims along:
 * { x, y, hit, nx, ny }. (x, y) is where the striker is at that moment, `hit`
 * the piece it touches (null: a wall) and (nx, ny) the way that piece will go,
 * or the way the striker comes off the wall.
 */
const aimLine = (pieces, seat, shot) => {
  const length = Math.sqrt(shot.dx * shot.dx + shot.dy * shot.dy) || 1;
  const ux = shot.dx / length;
  const uy = shot.dy / length;
  const sx = shot.x;
  const sy = BASE_Y[seat];
  let far = Infinity;
  let nx = ux;
  let ny = uy;
  let hit = null;
  if (ux !== 0) {
    far = ux < 0 ? (STRIKER_R - sx) / ux : (SIZE - STRIKER_R - sx) / ux;
    nx = -ux;
  }
  if (uy !== 0) {
    const t = uy < 0 ? (STRIKER_R - sy) / uy : (SIZE - STRIKER_R - sy) / uy;
    if (t < far) {
      far = t;
      nx = ux;
      ny = -uy;
    }
  }
  const reach = PIECE_R + STRIKER_R;
  for (let i = 0; i < pieces.length; i += 1) {
    const spot = pieces[i];
    if (!spot) continue;
    const px = spot[0] - sx;
    const py = spot[1] - sy;
    const along = px * ux + py * uy;
    if (along <= 0) continue;
    const side = px * px + py * py - along * along;
    if (side >= reach * reach) continue;
    const t = along - Math.sqrt(reach * reach - side);
    if (t >= far) continue;
    far = t > 0 ? t : 0;
    hit = i;
    nx = (spot[0] - (sx + ux * far)) / reach;
    ny = (spot[1] - (sy + uy * far)) / reach;
  }
  return { x: sx + ux * far, y: sy + uy * far, hit, nx, ny };
};

module.exports = {
  SIZE,
  PIECE_R,
  STRIKER_R,
  POCKET_R,
  POCKETS,
  PIECE_COUNT,
  STRIKER,
  BASE_Y,
  BASE_MIN_X,
  BASE_MAX_X,
  MAX_POWER,
  MAX_AIM,
  TOP_SPEED,
  DRAG,
  STRIKER_MASS,
  BOUNCE_PIECE,
  BOUNCE_WALL,
  kindOf,
  openingPieces,
  returnSpot,
  isFree,
  nearestFree,
  shotProblem,
  wholeAim,
  simulate,
  placeAt,
  aimLine,
};
