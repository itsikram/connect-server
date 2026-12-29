const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("./physics");
const GOLDEN = require("./fixtures/shots.json");
const { SOFT, seeded, shoot, tableWith } = require("./fixtures/tables");

const EMPTY = new Array(P.PIECE_COUNT).fill(null);
const straight = (power) => ({ x: 500, dx: 0, dy: -10000, power });
const quiet = { record: false };
/** The piece in a touch between the striker and a piece. */
const pieceOf = (event) => (event.a === P.STRIKER ? event.b : event.a);

/** Shots like people play them: from anywhere on the line, at some piece, soft or hard. */
const shotsAtPieces = (seed, count, visit) => {
  const random = seeded(seed);
  let pieces = P.openingPieces();
  for (let k = 0; k < count; k += 1) {
    if (pieces.filter(Boolean).length < 5) pieces = P.openingPieces();
    const seat = k % 2;
    const live = pieces.filter(Boolean);
    const [px, py] = live[Math.floor(random() * live.length)];
    const x = P.nearestFree(pieces, seat, 204 + Math.floor(random() * 592));
    const shot = { x, ...P.wholeAim(px - x + (random() - 0.5) * 60, py - P.BASE_Y[seat]), power: 150 + Math.floor(random() * 850) };
    pieces = visit(pieces, shot, seat);
  }
};

const assertFair = (pieces, note) => {
  assert.equal(pieces.length, P.PIECE_COUNT);
  pieces.forEach((spot, id) => {
    if (!spot) return;
    const [x, y] = spot;
    const inside = [x, y].every((value) => value >= P.PIECE_R - 0.01 && value <= P.SIZE - P.PIECE_R + 0.01);
    assert.ok(inside, `${note}: piece ${id} is off the board at ${x}, ${y}`);
    for (let other = id + 1; other < pieces.length; other += 1) {
      const next = pieces[other];
      if (!next) continue;
      const gap = Math.sqrt((x - next[0]) ** 2 + (y - next[1]) ** 2);
      assert.ok(gap > P.PIECE_R * 2 - 0.05, `${note}: pieces ${id} and ${other} are ${gap} apart`);
    }
  });
};

test("the opening: 19 pieces around the queen, nothing touching", () => {
  const pieces = P.openingPieces();
  assertFair(pieces, "opening");
  assert.deepEqual(pieces[0], [500, 500]);
  assert.deepEqual(["q", "w", "b"].map((kind) => pieces.filter((_, id) => P.kindOf(id) === kind).length), [1, 9, 9]);
  assert.notEqual(P.openingPieces()[0], pieces[0]); // everyone gets their own
});

test("the same shot gives exactly the same answer twice, and leaves its input alone", () => {
  const pieces = P.openingPieces();
  const shot = { x: 431, dx: 1234, dy: -9923, power: 937 };
  const before = JSON.stringify([pieces, shot]);
  const first = P.simulate(pieces, shot, 0);
  const second = P.simulate(pieces, shot, 0);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify([pieces, shot]), before);
  // A board that went over the network, and without the paths: still the same.
  const third = P.simulate(JSON.parse(before)[0], JSON.parse(before)[1], 0, quiet);
  assert.deepEqual(third, { ...first, tracks: {}, events: [] });
});

test("golden: these shots end exactly here", () => {
  // Every device works a shot out by itself and has to get the server's answer.
  // If this fails, the physics changed: games between an old and a new version
  // would show different boards. Only then is fixtures/shots.json to be made anew.
  let pieces = null;
  GOLDEN.forEach(({ seat, shot, opening, ...expected }, k) => {
    if (opening) pieces = P.openingPieces();
    const result = P.simulate(pieces, shot, seat, quiet);
    const { potted, striker, duration } = result;
    assert.deepEqual({ potted, striker, duration, pieces: result.pieces }, expected, `shot ${k}`);
    pieces = result.pieces;
  });
  assert.equal(GOLDEN.length, 16);
});

test("a straight shot at a piece in front of a pocket pockets it", () => {
  for (const turn of [0, 1]) {
    const { pieces } = tableWith({ turn, row: [7] });
    const result = P.simulate(pieces, shoot(turn, SOFT), turn);
    assert.deepEqual([result.potted, result.striker, result.pieces[7]], [[7], false, null]);
    const [hit, pocket] = [result.events.find((e) => e.type === "hit"), result.events.find((e) => e.type === "pocket")];
    assert.deepEqual([pieceOf(hit), pocket.a], [7, 7]);
    assert.ok(pocket.t > hit.t && pocket.t <= result.duration);
    // Its path leads to the edge of the pocket; the event says which pocket.
    const [x, y] = P.POCKETS[turn === 0 ? 0 : 2];
    assert.deepEqual([pocket.x, pocket.y], [x, y]);
    const end = P.placeAt(result.tracks[7], result.duration);
    assert.ok(Math.hypot(end.x - x, end.y - y) <= P.POCKET_R);
  }
});

test("a harder shot goes further, and walls send it back", () => {
  const reach = (power) => {
    const { tracks, duration } = P.simulate(EMPTY, straight(power), 0);
    return P.BASE_Y[0] - P.placeAt(tracks[P.STRIKER], duration).y;
  };
  assert.ok(reach(100) > 40 && reach(100) < 80);
  assert.ok(reach(300) > reach(100) * 5);
  const back = P.simulate(EMPTY, straight(1000), 0);
  assert.deepEqual(back.events.map((e) => e.type), ["wall", "wall"]);
  assert.ok(back.events[0].speed > back.events[1].speed);
});

test("the path of every body starts where it stood and ends where it rests", () => {
  const pieces = P.openingPieces();
  const { tracks, duration, pieces: after, potted } = P.simulate(pieces, { x: 540, dx: -300, dy: -10000, power: 800 }, 0);
  assert.ok(Object.keys(tracks).length > 10);
  Object.entries(tracks).forEach(([id, track]) => {
    for (let i = 3; i < track.length; i += 3) assert.ok(track[i] >= track[i - 3], `time runs back for ${id}`);
    if (Number(id) === P.STRIKER) return;
    const near = (place, spot) => Math.abs(place.x - spot[0]) < 1 && Math.abs(place.y - spot[1]) < 1;
    assert.ok(near(P.placeAt(track, 0), pieces[id]), `piece ${id} jumps at the start`);
    if (!potted.includes(Number(id))) assert.ok(near(P.placeAt(track, duration), after[id]), `piece ${id} jumps at the end`);
  });
});

test("many shots: nothing overlaps or leaves the board, and every shot comes to an end", () => {
  let fell = 0;
  shotsAtPieces(99, 260, (pieces, shot, seat) => {
    const result = P.simulate(pieces, shot, seat, quiet);
    assertFair(result.pieces, JSON.stringify(shot));
    assert.ok(result.duration < 12000);
    fell += result.potted.length;
    // What lay on the board still does, or is among the ones that fell.
    pieces.forEach((spot, id) => assert.equal(Boolean(spot), Boolean(result.pieces[id]) || result.potted.includes(id)));
    return result.pieces;
  });
  assert.ok(fell > 60, `only ${fell} fell`);
});

test("aimLine shows what the striker really meets first", () => {
  let met = 0;
  shotsAtPieces(7, 120, (pieces, soft, seat) => {
    const shot = { ...soft, power: 1000 }; // strong enough to get anywhere
    const line = P.aimLine(pieces, seat, shot);
    const result = P.simulate(pieces, shot, seat);
    const first = result.events[0];
    if (first.type !== "pocket") {
      const expected = line.hit === null ? ["wall", null] : ["hit", line.hit];
      assert.deepEqual([first.type, first.type === "hit" ? pieceOf(first) : null], expected, JSON.stringify(shot));
    }
    if (first.type === "hit") {
      met += 1;
      // Where they touch, halfway between their middles.
      const half = (P.STRIKER_R + P.PIECE_R) / 2;
      assert.ok(Math.abs(line.x + line.nx * half - first.x) < 0.1 && Math.abs(line.y + line.ny * half - first.y) < 0.1, "the place");
    }
    return P.simulate(pieces, soft, seat, quiet).pieces;
  });
  assert.ok(met > 60, `only ${met} met a piece`);
});

test("aimLine shows the way the piece it meets will go", () => {
  const one = [...EMPTY];
  one[4] = [530, 400]; // hit off its middle: it goes away to the right
  const line = P.aimLine(one, 0, straight(300));
  const track = P.simulate(one, straight(300), 0).tracks[4];
  const [dx, dy] = [track[track.length - 2] - 530, track[track.length - 1] - 400];
  const length = Math.sqrt(dx * dx + dy * dy);
  assert.equal(line.hit, 4);
  assert.ok(line.nx > 0.5);
  assert.ok(Math.abs(dx / length - line.nx) < 0.01 && Math.abs(dy / length - line.ny) < 0.01);
});

test("aimLine against a wall mirrors the direction", () => {
  const up = P.aimLine(EMPTY, 0, straight(500));
  assert.deepEqual([up.hit, up.x, up.y, up.ny], [null, 500, P.STRIKER_R, 1]);
  const side = P.aimLine(EMPTY, 1, { x: 700, dx: 10000, dy: 1000, power: 500 });
  assert.equal(side.hit, null);
  assert.ok(Math.abs(side.x - (P.SIZE - P.STRIKER_R)) < 1e-9 && side.nx < 0 && side.ny > 0);
});

test("shotProblem: says what is wrong with a shot", () => {
  const good = straight(500);
  const problem = (change, seat = 0, pieces = EMPTY) => P.shotProblem(pieces, seat, { ...good, ...change });
  assert.equal(problem({}), null);
  assert.equal(P.shotProblem(EMPTY, 0, null), "bad_shot");
  assert.equal(P.shotProblem(EMPTY, 0, "x"), "bad_shot");
  for (const x of [203, 797, 500.5, "500", NaN, undefined]) assert.equal(problem({ x }), "bad_place");
  for (const x of [204, 796]) assert.equal(problem({ x }), null);
  for (const power of [0, 1001, -5, 10.5, null, Infinity]) assert.equal(problem({ power }), "bad_power");
  for (const aim of [{ dx: 10001 }, { dy: -10001 }, { dx: 0.5 }, { dx: 3, dy: -4 }, { dx: 0, dy: 0 }, { dx: "1" }]) {
    assert.equal(problem(aim), "bad_aim");
  }
  // Every direction: back to the own side and along the own line as well.
  for (const seat of [0, 1]) for (const aim of [{}, { dy: 10000 }, { dx: 10000, dy: 0 }, { dx: -10000, dy: 0 }]) assert.equal(problem(aim, seat), null);

  const inTheWay = [...EMPTY];
  inTheWay[3] = [500, P.BASE_Y[0] + 20];
  assert.equal(problem({}, 0, inTheWay), "blocked");
  assert.equal(problem({ x: 540 }, 0, inTheWay), "blocked");
  assert.equal(problem({ x: 560 }, 0, inTheWay), null);
});

test("a piece behind the own line, or beside it, can be struck directly by both players", () => {
  for (const seat of [0, 1]) {
    const back = seat === 0 ? 1 : -1; // towards the player
    for (const [x, away] of [[500, 60], [420, 110], [700, 100], [300, 0], [90, 70], [930, 40]]) {
      const pieces = [...EMPTY];
      pieces[4] = [x, P.BASE_Y[seat] + away * back];
      const from = P.nearestFree(pieces, seat, x < 500 ? x + 90 : x - 90);
      const shot = { x: from, ...P.wholeAim(pieces[4][0] - from, pieces[4][1] - P.BASE_Y[seat]), power: 400 };
      assert.equal(P.shotProblem(pieces, seat, shot), null);
      assert.equal(P.aimLine(pieces, seat, shot).hit, 4, `seat ${seat}, piece at ${pieces[4]}: the guide`);
      const { events, pieces: after } = P.simulate(pieces, shot, seat);
      assert.equal(events[0].type, "hit");
      assert.equal(events[0].b === 4 || events[0].a === 4, true);
      assert.notDeepEqual(after[4], pieces[4]);
    }
  }
});

test("nearestFree finds the free place next to a piece, and a shot is allowed when there is none", () => {
  const one = [...EMPTY];
  one[3] = [500, P.BASE_Y[0]];
  assert.equal(P.nearestFree(one, 0, 510), 550);
  assert.equal(P.nearestFree(one, 0, 490), 450);
  assert.equal(P.nearestFree(one, 1, 500), 500); // the other line is free
  assert.equal(P.nearestFree(EMPTY, 0, -50), P.BASE_MIN_X);
  assert.equal(P.nearestFree(EMPTY, 0, "nonsense"), 500);
  const full = [...EMPTY];
  for (let id = 0; id < 9; id += 1) full[id] = [200 + id * 75, P.BASE_Y[0]];
  assert.equal(P.nearestFree(full, 0, 500), null);
  assert.equal(P.shotProblem(full, 0, straight(500)), null);
});

test("wholeAim keeps every direction, in whole numbers", () => {
  assert.deepEqual(P.wholeAim(0, -3), { dx: 0, dy: -10000 });
  assert.deepEqual(P.wholeAim(3, -4), { dx: 6000, dy: -8000 });
  assert.equal(P.wholeAim(0, 0), null);
  assert.equal(P.wholeAim(NaN, 1), null);
  const random = seeded(5);
  for (let k = 0; k < 200; k += 1) {
    const seat = k % 2;
    const aim = P.wholeAim(random() - 0.5, random() - 0.5);
    assert.equal(P.shotProblem(EMPTY, seat, { x: 500, ...aim, power: 1 }), null, JSON.stringify(aim));
  }
});

test("returnSpot: the middle, or the free place nearest to it", () => {
  assert.deepEqual(P.returnSpot(EMPTY), [500, 500]);
  const pieces = [...EMPTY];
  for (let id = 0; id < P.PIECE_COUNT; id += 1) pieces[id] = P.returnSpot(pieces);
  assertFair(pieces, "returned");
  pieces.forEach(([x, y]) => assert.ok(Math.sqrt((x - 500) ** 2 + (y - 500) ** 2) < 100));
});
