const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const P = require("./poolPhysics");
const GOLDEN = require("./fixtures/poolShots.json");
const { seeded, balls, toward, shootAround } = require("./fixtures/poolTables");

const quiet = { record: false };

const assertFair = (at, note) => {
  assert.equal(at.length, P.BALLS);
  at.forEach((spot, id) => {
    if (!spot) return;
    const [x, y] = spot;
    assert.ok(x > -20 && x < P.W + 20 && y > -20 && y < P.H + 20, `${note}: ball ${id} left the table at ${x}, ${y}`);
    for (const c of P.CUSHIONS) {
      const away = (x - c.ax) * c.nx + (y - c.ay) * c.ny;
      const along = (x - c.ax) * c.ex + (y - c.ay) * c.ey;
      if (along >= 0 && along <= c.length && away > -P.R) assert.ok(away > P.R - 0.1, `${note}: ball ${id} is in a cushion at ${x}, ${y}`);
    }
    for (const pocket of P.POCKETS) assert.ok(Math.hypot(x - pocket.x, y - pocket.y) > pocket.r - 1, `${note}: ball ${id} rests in a pocket`);
    for (let other = id + 1; other < at.length; other += 1) {
      if (!at[other]) continue;
      const gap = Math.hypot(x - at[other][0], y - at[other][1]);
      assert.ok(gap > P.R * 2 - 0.1, `${note}: balls ${id} and ${other} are ${gap} apart`);
    }
  });
};

test("golden shots come out to the last digit", () => {
  for (const one of GOLDEN) {
    const sim = P.simulate(one.balls, one.shot, quiet);
    assert.deepEqual(
      { balls: sim.balls, pots: sim.pots, first: sim.first, rail: sim.rail, railed: sim.railed, duration: sim.duration },
      one.result,
    );
  }
});

test("recording changes nothing, and the same shot is always the same", () => {
  shootAround(11, 60, (at, shot) => {
    const copy = JSON.stringify(at);
    const a = P.simulate(at, shot, quiet);
    const b = P.simulate(at, shot);
    assert.equal(JSON.stringify(at), copy, "the table given stays as it was");
    assert.deepEqual(a.balls, b.balls);
    assert.deepEqual(a.pots, b.pots);
    assert.equal(a.duration, b.duration);
    return a.balls;
  });
});

test("only arithmetic every engine rounds the same way", () => {
  const source = fs.readFileSync(path.join(__dirname, "poolPhysics.js"), "utf8");
  const used = new Set([...source.matchAll(/Math\.([A-Za-z0-9_]+)\(/g)].map((m) => m[1]));
  for (const name of used) assert.ok(["sqrt", "abs", "floor", "min", "max", "round"].includes(name), `Math.${name}`);
  assert.ok(!/\*\*[^/\n*]/.test(source.replace(/\/\*\*/g, "")), "no power operator");
});

test("thousands of wild shots: nothing escapes, overlaps or runs on", () => {
  let pots = 0;
  for (const seed of [1, 2, 3, 4]) {
    shootAround(seed, 1000, (at, shot, k) => {
      const sim = P.simulate(at, shot, quiet);
      assertFair(sim.balls, `seed ${seed} shot ${k}`);
      assert.ok(sim.duration < P.MAX_STEPS * P.STEP * 1000, "the balls come to rest by themselves");
      const before = at.filter(Boolean).length;
      assert.equal(sim.balls.filter(Boolean).length, before - sim.pots.length, "a ball leaves only through a pocket");
      pots += sim.pots.length;
      return sim.balls;
    });
  }
  assert.ok(pots > 200);
});

test("the hardest shots straight at every cushion, nose and pocket stay on the table", () => {
  const targets = [...P.NOSES, ...P.POCKETS.map((p) => [p.x, p.y]), [0, 500], [2000, 500], [700, 0], [1000, 1000]];
  for (const [fx, fy] of [[1000, 500], [100, 100], [1900, 870], [1000, 30], [31, 500]]) {
    for (const [tx, ty] of targets) {
      for (const side of [-100, 0, 100]) {
        const shot = toward([fx, fy], tx, ty, 1000, { top: side, side });
        if (shot.dx * shot.dx + shot.dy * shot.dy < 10000) continue;
        const sim = P.simulate(balls({ 0: [fx, fy] }), shot, quiet);
        assertFair(sim.balls, `from ${fx},${fy} at ${tx},${ty}`);
      }
    }
  }
});

test("energy never grows", () => {
  shootAround(21, 400, (at, shot, k) => {
    let last = Infinity;
    const speed = (P.TOP_SPEED * shot.power) / P.MAX_POWER;
    const sim = P.simulate(at, shot, {
      record: false,
      watch: (energy) => {
        assert.ok(energy <= last * 1.000001 + 1e-6, `shot ${k}: ${last} -> ${energy}`);
        // Never more than the cue gave: its speed, roll and side spin.
        assert.ok(energy <= speed * speed * 2.2 + 1e-6);
        last = energy;
      },
    });
    return sim.balls;
  });
});

test("top spin follows, back spin comes back, no spin stays about where it hit", () => {
  const at = balls({ 0: [500, 500], 1: [900, 500] });
  const end = (top) => P.simulate(at, { dx: 10000, dy: 0, power: 180, top, side: 0 }, quiet).balls[0][0];
  assert.ok(end(100) > end(0) + 100);
  assert.ok(end(-100) < 700, `drawn back to ${end(-100)}`);
  assert.ok(end(0) > 850);
});

test("side spin turns the ball off a cushion toward that side", () => {
  const at = balls({ 0: [700, 500] });
  /** Where the ball is a moment after it left the cushion. */
  const x = (side) => {
    const sim = P.simulate(at, { dx: 0, dy: -10000, power: 250, top: 0, side });
    const wall = sim.events.find((event) => event.type === "wall");
    return P.placeAt(sim.tracks[0], wall.t + 250).x;
  };
  assert.equal(x(0), 700);
  assert.ok(x(100) > 720, "right spin, shooting up the screen, goes right");
  assert.ok(x(-100) < 680);
});

test("straight shots drop into all six pockets", () => {
  const spots = [[150, 150], [1000, 150], [1850, 150], [1850, 850], [1000, 850], [150, 850]];
  spots.forEach((spot, pocket) => {
    const mouth = P.MOUTHS[pocket];
    const sim = P.simulate(balls({ 0: spot }), toward(spot, mouth[0], mouth[1], 250), quiet);
    assert.deepEqual(sim.pots, [{ ball: 0, pocket }]);
    assert.equal(sim.balls[0], null);
  });
});

test("a ball rolling along a cushion passes the middle pocket and drops in the corner", () => {
  const sim = P.simulate(balls({ 0: [300, P.R] }), { dx: 10000, dy: 0, power: 420, top: 0, side: 0 }, quiet);
  assert.deepEqual(sim.pots, [{ ball: 0, pocket: 2 }]);
});

test("the break spreads the rack and is mostly legal", () => {
  const random = seeded(5);
  let railed = 0;
  let legal = 0;
  for (let k = 0; k < 100; k += 1) {
    const sim = P.simulate(P.rack(random), { dx: 10000, dy: Math.round((random() - 0.5) * 100), power: 1000, top: 0, side: 0 }, quiet);
    railed += sim.railed;
    if (sim.pots.some((p) => p.ball) || sim.railed >= 4) legal += 1;
  }
  assert.ok(railed > 500, `${railed / 100} balls to a cushion`);
  assert.ok(legal > 90);
});

test("the rack: 8 in the middle, a solid and a stripe in the back corners", () => {
  for (let seed = 1; seed < 50; seed += 1) {
    const at = P.rack(seeded(seed));
    assert.ok(at.every(Boolean));
    assert.deepEqual(at[0], [P.HEAD_X, P.H / 2]);
    assert.ok(Math.abs(at[8][1] - P.H / 2) < 1);
    const back = Math.max(...at.map((s) => s[0]));
    const row = at.map((s, id) => ({ s, id })).filter((b) => b.s[0] > back - 5).sort((a, b) => a.s[1] - b.s[1]);
    assert.equal(row.length, 5);
    assert.notEqual(P.kindOf(row[0].id), P.kindOf(row[4].id));
  }
});

test("tracks and events tell the shot as it happens", () => {
  const at = P.rack(seeded(3));
  const sim = P.simulate(at, { dx: 10000, dy: 30, power: 1000, top: 0, side: 0 });
  assert.equal(sim.events[0].type, "cue");
  let last = 0;
  for (const event of sim.events) {
    assert.ok(event.t >= last - 1e-9);
    last = event.t;
  }
  sim.balls.forEach((spot, id) => {
    const track = sim.tracks[id];
    if (!track) return assert.ok(Math.hypot(spot[0] - at[id][0], spot[1] - at[id][1]) < 0.5, "a ball without a path stays put");
    const end = P.placeAt(track, 1e9);
    if (spot) assert.ok(Math.hypot(end.x - spot[0], end.y - spot[1]) < 1, `ball ${id}`);
    else {
      const pot = sim.pots.find((p) => p.ball === id);
      assert.deepEqual(end, { x: P.POCKETS[pot.pocket].x, y: P.POCKETS[pot.pocket].y });
    }
    assert.deepEqual(P.placeAt(track, 0), { x: at[id][0], y: at[id][1] });
  });
});

test("the aim line: first ball, both directions, a pocket, a cushion", () => {
  const at = balls({ 0: [500, 500], 3: [900, 500], 5: [900, 800] });
  const full = P.aimLine(at, { dx: 10000, dy: 0 });
  assert.equal(full.ball, 3);
  assert.ok(Math.abs(full.x - 850) < 1e-6);
  assert.ok(full.object.x > 0.99 && Math.abs(full.cue.x) < 0.01);
  const thin = P.aimLine(at, toward([500, 500], 900, 540, 500));
  assert.ok(thin.object.y < 0 && thin.cue.y > 0, "the two part ways");
  const wall = P.aimLine(at, { dx: 0, dy: -10000 });
  assert.equal(wall.ball, null);
  assert.ok(Math.abs(wall.y - P.R) < 1e-6 && wall.cue.y > 0.99);
  assert.equal(P.aimLine(at, toward([500, 500], 0, 0, 500)).pocket, 0);
  assert.equal(P.aimLine(at, { x: 900, y: 200, dx: 0, dy: 10000 }).ball, 3);
});

test("placing the cue ball", () => {
  const at = balls({ 1: [500, 500] });
  assert.equal(P.canPlace(at, 520, 500, "table"), false);
  assert.equal(P.canPlace(at, 900, 500, "head"), false);
  assert.equal(P.canPlace(at, 900, 500, "table"), true);
  assert.equal(P.canPlace(at, 10, 500, "table"), false);
  const spot = P.nearestPlace(at, 500, 500, "head");
  assert.ok(P.canPlace(at, spot.x, spot.y, "head"));
  assert.ok(Number.isInteger(spot.x) && Number.isInteger(spot.y));
});
