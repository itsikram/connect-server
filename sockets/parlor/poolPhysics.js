// How pool balls slide, roll, bounce off the cushions and drop.
//
// Identical copies (../../../expo-connect-app/scripts/sync-parlor.js):
//   server/sockets/parlor/poolPhysics.js, web/src/pages/parlor/lib/poolPhysics.js,
//   expo-connect-app/src/lib/parlor/poolPhysics.js
//
// A shot is a few whole numbers and every device works out the rest by itself.
// That only holds while all of them get exactly the same answer, so this file
// uses nothing but + - * / and Math.sqrt, abs, floor, min, max, round, which
// every JavaScript engine rounds the same way. No sin, cos, atan2, pow, exp.
//
// The playing surface is 2000 by 1000, x to the right and y down. Ball 0 is the
// cue ball, 1..7 solids, 8 the black, 9..15 stripes.
"use strict";

const W = 2000;
const H = 1000;
const R = 25;
const BALLS = 16;
const HEAD_X = 500; // the cue ball breaks from this line or behind it
const FOOT_X = 1500; // the front ball of the rack

const CORNER = 76; // from the corner to where a cushion ends
const SIDE = 56; // half the mouth of a middle pocket
const DEPTH = 50; // how far the jaws go back

// Clockwise from the top left. A ball drops when its middle comes within r.
const POCKETS = [
  { x: -12, y: -12, r: 50 },
  { x: W / 2, y: -40, r: 45 },
  { x: W + 12, y: -12, r: 50 },
  { x: W + 12, y: H + 12, r: 50 },
  { x: W / 2, y: H + 40, r: 45 },
  { x: -12, y: H + 12, r: 50 },
];
// Where to send a ball so that it falls: the middle of each mouth, a bit inside.
const MOUTHS = [
  [18, 18],
  [W / 2, 0],
  [W - 18, 18],
  [W - 18, H - 18],
  [W / 2, H],
  [18, H - 18],
];

const MAX_POWER = 1000;
const MAX_AIM = 10000;
const MAX_SPIN = 100;

const TOP_SPEED = 7500; // units per second at full power
const SLIDE = 1400; // speed lost or won per second while the cloth grips a sliding ball
const ROLL = 170; // speed lost per second by a rolling ball ...
const DRAG = 0.25; // ... and this much of its speed besides
const SPIN_FADE = 250; // side spin lost per second
const BOUNCE_BALL = 0.95;
const BOUNCE_CUSHION = 0.8;
const CUSHION_ROLL = -0.2; // what is left of the roll into a cushion
const SIDE_KICK = 0.6; // how much side spin pushes along a cushion
const SIDE_KEPT = 0.55;
const SIDE_SPEED = 0.4; // side spin at its most, as part of the shot's speed
const FOLLOW = 1.25; // roll at full top spin, as part of the shot's speed
const DRAW = 1.6; // and at full back spin, backwards: spin can outrun the ball
const SOFT = 20; // touches slower than this don't bounce

const STEP = 1 / 120;
const MAX_STEPS = 120 * 20;
const TOUCHING = 0.01; // square units: nearer than this counts as touching
const RESTING = 2; // balls that touch and close in slower than this lean on each other
const MAX_TOUCHES = 80; // in one step; the break needs the most
const SAMPLE_EVERY = 4; // steps between two points of a recorded path

const round3 = (value) => Math.round(value * 1000) / 1000;
const kindOf = (id) => (id === 0 ? "cue" : id === 8 ? "eight" : id < 8 ? "solid" : "stripe");

/** A cushion face from a to b; its normal looks toward (ix, iy). */
const face = (ax, ay, bx, by, ix, iy) => {
  const length = Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay));
  const ex = (bx - ax) / length;
  const ey = (by - ay) / length;
  let nx = -ey;
  let ny = ex;
  if ((ix - ax) * nx + (iy - ay) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  return { ax, ay, bx, by, ex, ey, nx, ny, length };
};

const CUSHIONS = [];
const NOSES = []; // the points where a cushion turns into its pocket
(() => {
  const middle = [W / 2, H / 2];
  const rail = (ax, ay, bx, by) => {
    CUSHIONS.push(face(ax, ay, bx, by, middle[0], middle[1]));
    NOSES.push([ax, ay], [bx, by]);
  };
  rail(CORNER, 0, W / 2 - SIDE, 0);
  rail(W / 2 + SIDE, 0, W - CORNER, 0);
  rail(W, CORNER, W, H - CORNER);
  rail(W - CORNER, H, W / 2 + SIDE, H);
  rail(W / 2 - SIDE, H, CORNER, H);
  rail(0, H - CORNER, 0, CORNER);
  // Corner jaws: they close in a little toward the back of the pocket.
  [
    [0, 0, 1, 1],
    [W, 0, -1, 1],
    [W, H, -1, -1],
    [0, H, 1, -1],
  ].forEach((corner) => {
    const x = corner[0];
    const y = corner[1];
    const sx = corner[2]; // toward the table
    const sy = corner[3];
    const inX = x + sx * 20; // a point between the two jaws
    const inY = y + sy * 20;
    const back = DEPTH * 1.2;
    CUSHIONS.push(face(x + sx * CORNER, y, x + sx * (CORNER - back), y - sy * DEPTH, inX, inY));
    CUSHIONS.push(face(x, y + sy * CORNER, x - sx * DEPTH, y + sy * (CORNER - back), inX, inY));
  });
  [
    [0, -1],
    [H, 1],
  ].forEach((end) => {
    const y = end[0];
    const out = end[1];
    for (const side of [-1, 1]) {
      const x = W / 2 + side * SIDE;
      CUSHIONS.push(face(x, y, x - side * DEPTH * 0.25, y + out * DEPTH, W / 2, y));
    }
  });
})();

/**
 * When a point moving from (px, py) with (vx, vy) first comes within `reach` of
 * (cx, cy), or -1. 0 when it is that near already and still closing in at
 * `least` or more, so that a ball leaning on something is left alone.
 */
const timeToPoint = (px, py, vx, vy, cx, cy, reach, least) => {
  const dx = cx - px;
  const dy = cy - py;
  const toward = dx * vx + dy * vy;
  if (toward <= 0) return -1;
  const c = dx * dx + dy * dy - reach * reach;
  if (c <= 0) return toward * toward < least * least * (dx * dx + dy * dy) ? -1 : 0;
  const speed2 = vx * vx + vy * vy;
  const root = toward * toward - speed2 * c;
  if (root <= 0) return -1;
  return (toward - Math.sqrt(root)) / speed2;
};

/** When a ball reaches the flat of a cushion, or -1. */
const timeToFace = (px, py, vx, vy, c, least) => {
  const closing = vx * c.nx + vy * c.ny;
  if (closing >= -least) return -1;
  const away = (px - c.ax) * c.nx + (py - c.ay) * c.ny;
  if (away <= 0) return -1; // behind it
  const t = away <= R ? 0 : (R - away) / closing;
  const along = (px + vx * t - c.ax) * c.ex + (py + vy * t - c.ay) * c.ey;
  return along >= 0 && along <= c.length ? t : -1;
};

const isFree = (balls, x, y, skip) => {
  const reach = R * 2;
  for (let i = 0; i < balls.length; i += 1) {
    const spot = balls[i];
    if (!spot || i === skip) continue;
    const dx = spot[0] - x;
    const dy = spot[1] - y;
    if (dx * dx + dy * dy < reach * reach) return false;
  }
  return true;
};

/** May the cue ball be put at (x, y)? `area` is 'head' (behind the line) or 'table'. */
const canPlace = (balls, x, y, area) =>
  x >= R && x <= (area === "head" ? HEAD_X : W - R) && y >= R && y <= H - R && isFree(balls, x, y, 0);

/** The free whole-number place nearest to (x, y). */
const nearestPlace = (balls, x, y, area) => {
  const maxX = area === "head" ? HEAD_X : W - R;
  const wantX = Math.round(Math.max(R, Math.min(maxX, Number(x) || HEAD_X)));
  const wantY = Math.round(Math.max(R, Math.min(H - R, Number(y) || H / 2)));
  if (canPlace(balls, wantX, wantY, area)) return { x: wantX, y: wantY };
  for (let ring = 1; ring < W / 5; ring += 1) {
    const d = ring * 5;
    for (let k = -ring; k <= ring; k += 1) {
      const s = k * 5;
      const spots = [
        [wantX + s, wantY - d],
        [wantX + s, wantY + d],
        [wantX - d, wantY + s],
        [wantX + d, wantY + s],
      ];
      for (const spot of spots) if (canPlace(balls, spot[0], spot[1], area)) return { x: spot[0], y: spot[1] };
    }
  }
  return null;
};

/**
 * The balls before the break: cue ball on the head spot, the others in a
 * triangle with the 8 in its middle and a solid and a stripe in the back
 * corners. `random` decides the rest.
 */
const rack = (random) => {
  const rest = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const kept = rest[i];
    rest[i] = rest[j];
    rest[j] = kept;
  }
  const take = (kind) => {
    const at = rest.findIndex((id) => kindOf(id) === kind);
    return rest.splice(at, 1)[0];
  };
  const corner1 = take("solid");
  const corner2 = take("stripe");
  const flip = random() < 0.5;
  const fixed = { 4: 8, 10: flip ? corner2 : corner1, 14: flip ? corner1 : corner2 };
  const balls = new Array(BALLS).fill(null);
  balls[0] = [HEAD_X, H / 2];
  // A hair tighter than touching, and never quite straight: a rack with gaps
  // passes the whole break down one line of balls and hardly spreads.
  const spacing = R * 2 - 0.2;
  const loose = () => (random() - 0.5) * 0.4;
  const rowStep = (spacing * Math.sqrt(3)) / 2;
  let place = 0;
  for (let row = 0; row < 5; row += 1) {
    for (let k = 0; k <= row; k += 1) {
      const id = fixed[place] !== undefined ? fixed[place] : rest.pop();
      balls[id] = [round3(FOOT_X + row * rowStep + loose()), round3(H / 2 + (k - row / 2) * spacing + loose())];
      place += 1;
    }
  }
  return balls;
};

const speedOf = (power) => (TOP_SPEED * power) / MAX_POWER;

/**
 * Plays one shot out. `balls` is 16 entries [x, y] or null (down), with the cue
 * ball on the table; it stays as it is. shot: { dx, dy, power, top, side }.
 *
 * Returns
 *   balls    where everything came to rest (null: in a pocket)
 *   pots     [{ ball, pocket }] in the order they fell
 *   first    the ball the cue ball touched first, or null
 *   rail     a ball touched a cushion after that first touch
 *   railed   how many object balls touched a cushion at all (the break rule)
 *   duration in milliseconds
 *   tracks   for each ball that moved: [t, x, y, t, x, y, ...]
 *   events   { t, type: 'cue' | 'hit' | 'wall' | 'pocket', a, b, pocket, speed, x, y }
 * With record: false there are no tracks and events (the computer trying shots).
 * `watch` is told the energy of all balls after every step (tests).
 */
const simulate = (balls, shot, options) => {
  const record = !(options && options.record === false);
  const watch = options && options.watch;
  const x = new Float64Array(BALLS);
  const y = new Float64Array(BALLS);
  const vx = new Float64Array(BALLS); // how the ball moves
  const vy = new Float64Array(BALLS);
  const ux = new Float64Array(BALLS); // how fast its spin would carry it: equal to v when rolling
  const uy = new Float64Array(BALLS);
  const on = new Uint8Array(BALLS);
  const hitRail = new Uint8Array(BALLS);
  for (let i = 0; i < BALLS; i += 1) {
    const spot = balls[i];
    if (!spot) continue;
    on[i] = 1;
    x[i] = spot[0];
    y[i] = spot[1];
  }

  const length = Math.sqrt(shot.dx * shot.dx + shot.dy * shot.dy);
  const speed = speedOf(shot.power);
  const top = (shot.top || 0) / MAX_SPIN;
  const roll = speed * top * (top > 0 ? FOLLOW : DRAW);
  vx[0] = (shot.dx / length) * speed;
  vy[0] = (shot.dy / length) * speed;
  ux[0] = (shot.dx / length) * roll;
  uy[0] = (shot.dy / length) * roll;
  let side = ((shot.side || 0) / MAX_SPIN) * speed * SIDE_SPEED; // the cue ball's alone

  const tracks = {};
  const events = [];
  const pots = [];
  let first = null;
  let rail = false;
  let time = 0; // seconds

  const mark = (i) => {
    if (!record) return;
    const t = time * 1000;
    // Every path begins where its ball lay.
    const track = tracks[i] || (tracks[i] = [0, balls[i][0], balls[i][1]]);
    const last = track.length - 3;
    // Two points at the same moment: only the later one counts.
    if (last >= 0 && t - track[last] < 0.5) {
      track[last + 1] = x[i];
      track[last + 2] = y[i];
      return;
    }
    track.push(t, x[i], y[i]);
  };
  const note = (type, a, b, pocket, hard, px, py) => {
    if (record) events.push({ t: time * 1000, type, a, b, pocket, speed: hard, x: px, y: py });
  };

  let moving = [0];
  const refreshMoving = () => {
    const next = [];
    for (let i = 0; i < BALLS; i += 1) {
      if (on[i] && (vx[i] !== 0 || vy[i] !== 0 || ux[i] !== 0 || uy[i] !== 0)) next.push(i);
    }
    moving = next;
  };
  mark(0);
  note("cue", 0, null, null, speed, x[0], y[0]);

  const strike = (i, j) => {
    const px = x[j] - x[i];
    const py = y[j] - y[i];
    const gap = Math.sqrt(px * px + py * py) || 1;
    const nx = px / gap;
    const ny = py / gap;
    const closing = (vx[i] - vx[j]) * nx + (vy[i] - vy[j]) * ny;
    if (closing <= 0) return;
    const push = ((1 + (closing < SOFT ? 0 : BOUNCE_BALL)) * closing) / 2;
    mark(i);
    mark(j);
    vx[i] -= push * nx;
    vy[i] -= push * ny;
    vx[j] += push * nx;
    vy[j] += push * ny;
    if (first === null && (i === 0 || j === 0)) first = i === 0 ? j : i;
    note("hit", i, j, null, closing, x[i] + (nx * gap) / 2, y[i] + (ny * gap) / 2);
  };

  /** Off a cushion whose face, or nose, looks (nx, ny). */
  const bounce = (i, nx, ny) => {
    const vn = vx[i] * nx + vy[i] * ny;
    if (vn >= 0) return;
    mark(i);
    const hard = -vn;
    const spin = i === 0 ? side : 0;
    const before = vx[i] * vx[i] + vy[i] * vy[i] + 0.4 * (ux[i] * ux[i] + uy[i] * uy[i]) + spin * spin;
    const out = hard < SOFT ? 0 : hard * BOUNCE_CUSHION;
    vx[i] += (out - vn) * nx;
    vy[i] += (out - vn) * ny;
    const un = ux[i] * nx + uy[i] * ny;
    ux[i] += (CUSHION_ROLL - 1) * un * nx;
    uy[i] += (CUSHION_ROLL - 1) * un * ny;
    if (spin !== 0) {
      // Side spin grips the cushion: right spin throws the ball to the shooter's right.
      const most = hard * 0.6;
      const kick = Math.max(-most, Math.min(most, spin * SIDE_KICK));
      vx[i] += ny * kick;
      vy[i] -= nx * kick;
      side *= SIDE_KEPT;
      // A cushion can't give the ball more than it came with.
      const after = vx[i] * vx[i] + vy[i] * vy[i] + 0.4 * (ux[i] * ux[i] + uy[i] * uy[i]) + side * side;
      if (after > before) {
        const keep = Math.sqrt(before / after);
        vx[i] *= keep;
        vy[i] *= keep;
        ux[i] *= keep;
        uy[i] *= keep;
        side *= keep;
      }
    }
    if (i !== 0) hitRail[i] = 1;
    if (first !== null) rail = true;
    note("wall", i, null, null, hard, x[i] - nx * R, y[i] - ny * R);
  };

  const drop = (i, pocket) => {
    const hard = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]);
    mark(i);
    const px = x[i];
    const py = y[i];
    on[i] = 0;
    vx[i] = 0;
    vy[i] = 0;
    ux[i] = 0;
    uy[i] = 0;
    pots.push({ ball: i, pocket });
    note("pocket", i, null, pocket, hard, px, py);
    // The path ends in the middle of the pocket, a moment later.
    if (record) tracks[i].push(time * 1000 + 80, POCKETS[pocket].x, POCKETS[pocket].y);
  };

  let steps = 0;
  while (moving.length && steps < MAX_STEPS) {
    steps += 1;
    let left = STEP;
    let touches = 0;
    for (;;) {
      // What happens first in the time that is left?
      let soon = left;
      let a = -1;
      let what = 0; // 1 ball, 2 cushion, 3 nose, 4 pocket
      let b = -1;
      let pushed = false; // balls that already touch were pushed on: look again
      if (touches < MAX_TOUCHES) {
        for (let k = 0; k < moving.length; k += 1) {
          const i = moving[k];
          const xi = x[i];
          const yi = y[i];
          const vxi = vx[i];
          const vyi = vy[i];
          const ex = xi + vxi * soon;
          const ey = yi + vyi * soon;
          // Cushions and pockets are only near the edge of the table.
          if (xi < R || xi > W - R || yi < R || yi > H - R || ex < R || ex > W - R || ey < R || ey > H - R) {
            for (let c = 0; c < CUSHIONS.length; c += 1) {
              const t = timeToFace(xi, yi, vxi, vyi, CUSHIONS[c], RESTING);
              if (t >= 0 && t < soon) {
                soon = t;
                a = i;
                what = 2;
                b = c;
              }
            }
            for (let c = 0; c < NOSES.length; c += 1) {
              const t = timeToPoint(xi, yi, vxi, vyi, NOSES[c][0], NOSES[c][1], R, RESTING);
              if (t >= 0 && t < soon) {
                soon = t;
                a = i;
                what = 3;
                b = c;
              }
            }
            for (let c = 0; c < POCKETS.length; c += 1) {
              const p = POCKETS[c];
              const t = timeToPoint(xi, yi, vxi, vyi, p.x, p.y, p.r, 0);
              if (t >= 0 && t < soon) {
                soon = t;
                a = i;
                what = 4;
                b = c;
              }
            }
          }
          const still = vxi === 0 && vyi === 0;
          for (let j = 0; j < BALLS; j += 1) {
            if (j === i || !on[j]) continue;
            // Two moving balls are looked at once, from the lower one's side.
            const otherStill = vx[j] === 0 && vy[j] === 0;
            if (still && otherStill) continue;
            if (j < i && (!otherStill || ux[j] !== 0 || uy[j] !== 0)) continue;
            const reach = R * 2;
            const wx = vxi - vx[j];
            const wy = vyi - vy[j];
            const px = x[j] - xi;
            if ((px < 0 ? -px : px) - reach > (wx < 0 ? -wx : wx) * soon) continue;
            const py = y[j] - yi;
            if ((py < 0 ? -py : py) - reach > (wy < 0 ? -wy : wy) * soon) continue;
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
            if (t < soon) {
              soon = t > 0 ? t : 0;
              a = i;
              what = 1;
              b = j;
            }
          }
        }
        if (pushed) {
          refreshMoving();
          continue;
        }
      }
      time += soon;
      left -= soon;
      for (let k = 0; k < moving.length; k += 1) {
        const i = moving[k];
        x[i] += vx[i] * soon;
        y[i] += vy[i] * soon;
      }
      if (a < 0) break;
      touches += 1;
      if (what === 1) strike(a, b);
      else if (what === 2) bounce(a, CUSHIONS[b].nx, CUSHIONS[b].ny);
      else if (what === 3) {
        const nx = x[a] - NOSES[b][0];
        const ny = y[a] - NOSES[b][1];
        const gap = Math.sqrt(nx * nx + ny * ny) || 1;
        bounce(a, nx / gap, ny / gap);
      } else drop(a, b);
      refreshMoving();
    }

    // The cloth: a sliding ball is gripped until it rolls, a rolling one slows.
    refreshMoving();
    let stopped = false;
    if (side !== 0) {
      const fade = SPIN_FADE * STEP;
      side = side > fade ? side - fade : side < -fade ? side + fade : 0;
    }
    for (let k = 0; k < moving.length; k += 1) {
      const i = moving[k];
      const sx = vx[i] - ux[i];
      const sy = vy[i] - uy[i];
      const slip = Math.sqrt(sx * sx + sy * sy);
      const grip = SLIDE * STEP;
      if (slip > grip * 3.5) {
        const gx = (sx / slip) * grip;
        const gy = (sy / slip) * grip;
        vx[i] -= gx;
        vy[i] -= gy;
        ux[i] += gx * 2.5;
        uy[i] += gy * 2.5;
      } else {
        if (slip > 0) {
          vx[i] = (5 * vx[i] + 2 * ux[i]) / 7;
          vy[i] = (5 * vy[i] + 2 * uy[i]) / 7;
        }
        const now = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]);
        const next = now - (ROLL + DRAG * now) * STEP;
        if (next <= 0) {
          vx[i] = 0;
          vy[i] = 0;
          mark(i);
          stopped = true;
        } else {
          vx[i] *= next / now;
          vy[i] *= next / now;
        }
        ux[i] = vx[i];
        uy[i] = vy[i];
      }
      if (steps % SAMPLE_EVERY === 0 && (vx[i] !== 0 || vy[i] !== 0)) mark(i);
    }
    if (watch) {
      let energy = side * side;
      for (let i = 0; i < BALLS; i += 1) energy += vx[i] * vx[i] + vy[i] * vy[i] + 0.4 * (ux[i] * ux[i] + uy[i] * uy[i]);
      watch(energy);
    }
    if (stopped) refreshMoving();
  }
  for (let k = 0; k < moving.length; k += 1) mark(moving[k]);

  // Balls that ended pressed into each other or into a cushion are eased out.
  const reach = R * 2;
  for (let pass = 0; pass < 20; pass += 1) {
    let moved = false;
    for (let i = 0; i < BALLS; i += 1) {
      if (!on[i]) continue;
      for (let j = i + 1; j < BALLS; j += 1) {
        if (!on[j]) continue;
        const px = x[j] - x[i];
        const py = y[j] - y[i];
        const apart = px * px + py * py;
        if (apart >= reach * reach - 0.01) continue;
        const gap = Math.sqrt(apart);
        const nx = gap > 0 ? px / gap : 1;
        const ny = gap > 0 ? py / gap : 0;
        const each = (reach - gap) / 2 + 0.002;
        x[i] -= nx * each;
        y[i] -= ny * each;
        x[j] += nx * each;
        y[j] += ny * each;
        moved = true;
      }
      for (let c = 0; c < CUSHIONS.length; c += 1) {
        const f = CUSHIONS[c];
        const away = (x[i] - f.ax) * f.nx + (y[i] - f.ay) * f.ny;
        const along = (x[i] - f.ax) * f.ex + (y[i] - f.ay) * f.ey;
        if (away > -R && away < R - 0.005 && along >= 0 && along <= f.length) {
          x[i] += (R - away) * f.nx;
          y[i] += (R - away) * f.ny;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }

  const rest = [];
  for (let i = 0; i < BALLS; i += 1) rest.push(on[i] ? [round3(x[i]), round3(y[i])] : null);
  // A path ends where its ball was eased to.
  for (let i = 0; record && i < BALLS; i += 1) {
    if (on[i] && tracks[i]) tracks[i].splice(-2, 2, rest[i][0], rest[i][1]);
  }
  let railed = 0;
  for (let i = 1; i < BALLS; i += 1) railed += hitRail[i];
  return { balls: rest, pots, first, rail, railed, duration: Math.round(time * 1000), tracks, events };
};

/** Where a ball is at `t` milliseconds along its track. */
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
 * The first thing the cue ball would meet, for the line a player aims along:
 * { x, y, ball, pocket, object, cue }. (x, y) is where the cue ball is at that
 * moment. `ball` is the one it touches (or null), `pocket` the one it would
 * drop into (or null). `object` is the way the touched ball goes and `cue` the
 * way the cue ball goes on: { x, y } arrows whose length (0..1) is the share of
 * the speed. With nothing touched, `cue` is the way off the cushion.
 */
const aimLine = (balls, shot) => {
  const length = Math.sqrt(shot.dx * shot.dx + shot.dy * shot.dy) || 1;
  const ax = shot.dx / length;
  const ay = shot.dy / length;
  const sx = shot.x !== undefined ? shot.x : balls[0][0];
  const sy = shot.y !== undefined ? shot.y : balls[0][1];
  let far = W * 2;
  let ball = null;
  let pocket = null;
  let object = null;
  let cue = { x: 0, y: 0 };
  const wall = (t, nx, ny) => {
    far = t;
    pocket = null;
    const vn = ax * nx + ay * ny;
    cue = { x: ax - 2 * vn * nx, y: ay - 2 * vn * ny };
  };
  for (const c of CUSHIONS) {
    const t = timeToFace(sx, sy, ax, ay, c, 0);
    if (t >= 0 && t < far) wall(t, c.nx, c.ny);
  }
  for (const nose of NOSES) {
    const t = timeToPoint(sx, sy, ax, ay, nose[0], nose[1], R, 0);
    if (t >= 0 && t < far) wall(t, (sx + ax * t - nose[0]) / R, (sy + ay * t - nose[1]) / R);
  }
  POCKETS.forEach((p, index) => {
    const t = timeToPoint(sx, sy, ax, ay, p.x, p.y, p.r, 0);
    if (t >= 0 && t < far) {
      far = t;
      pocket = index;
      cue = { x: 0, y: 0 };
    }
  });
  for (let i = 1; i < balls.length; i += 1) {
    const spot = balls[i];
    if (!spot) continue;
    const t = timeToPoint(sx, sy, ax, ay, spot[0], spot[1], R * 2, 0);
    if (t < 0 || t >= far) continue;
    far = t;
    ball = i;
    pocket = null;
    const nx = (spot[0] - (sx + ax * t)) / (R * 2);
    const ny = (spot[1] - (sy + ay * t)) / (R * 2);
    const full = ax * nx + ay * ny; // 1: straight on
    object = { x: nx * full, y: ny * full };
    // Along the tangent; top and back spin then pull it forward or back.
    const spin = ((shot.top || 0) / MAX_SPIN) * 0.5 * full;
    cue = { x: ax - nx * full + ax * spin, y: ay - ny * full + ay * spin };
  }
  return { x: sx + ax * far, y: sy + ay * far, ball, pocket, object, cue };
};

module.exports = {
  W,
  H,
  R,
  BALLS,
  HEAD_X,
  FOOT_X,
  POCKETS,
  MOUTHS,
  CUSHIONS,
  NOSES,
  MAX_POWER,
  MAX_AIM,
  MAX_SPIN,
  TOP_SPEED,
  MAX_STEPS,
  STEP,
  kindOf,
  rack,
  canPlace,
  nearestPlace,
  simulate,
  placeAt,
  aimLine,
};
