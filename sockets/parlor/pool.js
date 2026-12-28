// The rules of 8 ball, and the game as the table host (./core.js) sees it.
//
// Identical copies, like ./poolPhysics.js:
//   server/sockets/parlor/pool.js, web/src/pages/parlor/lib/pool.js,
//   expo-connect-app/src/lib/parlor/pool.js
//
// The break comes from behind the line and must pocket a ball or send four to a
// cushion, or the other player takes the table as it lies or racks and breaks.
// The table stays open until somebody pockets a ball in a legal shot after the
// break. A foul (cue ball down, nothing touched, wrong ball first, no cushion
// after the touch) gives the other player the cue ball in hand. The 8 goes last,
// into the pocket named before the shot; any other way of pocketing it loses.
"use strict";

const P = require("./poolPhysics");

const GROUPS = ["solid", "stripe"];
const PHASES = ["break", "choose", "play", "over"];

const isWhole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const other = (seat) => 1 - seat;
const copyBalls = (balls) => balls.map((spot) => (spot ? [spot[0], spot[1]] : null));

const leftOf = (balls, group) => {
  let left = 0;
  for (let id = 1; id < P.BALLS; id += 1) if (balls[id] && P.kindOf(id) === group) left += 1;
  return left;
};

/** What a seat has to touch first: 'any' (open table), 'solid', 'stripe' or 'eight'. */
const needOf = (table, seat) => {
  const group = table.groups[seat];
  if (!group) return "any";
  return leftOf(table.balls, group) ? group : "eight";
};

const mayHit = (need, id) => (need === "any" ? id !== 8 : P.kindOf(id) === need);

/** Must the player to act name a pocket for the 8? */
const mustCall = (table) => table.phase === "play" && needOf(table, table.turn) === "eight";

const freshTable = (breaker, random) => ({
  balls: P.rack(random),
  breaker,
  turn: breaker,
  phase: "break",
  groups: [null, null],
  inHand: "head",
  shots: 0,
  winner: null,
  reason: null,
});

/** The shot's own numbers, or what is wrong with them. */
const cleanShot = (table, raw) => {
  if (!raw || typeof raw !== "object") return { error: "bad_shot" };
  if (!isWhole(raw.power, 1, P.MAX_POWER)) return { error: "bad_power" };
  if (!isWhole(raw.dx, -P.MAX_AIM, P.MAX_AIM) || !isWhole(raw.dy, -P.MAX_AIM, P.MAX_AIM)) return { error: "bad_aim" };
  if (raw.dx * raw.dx + raw.dy * raw.dy < 100 * 100) return { error: "bad_aim" };
  const top = raw.top === undefined ? 0 : raw.top;
  const side = raw.side === undefined ? 0 : raw.side;
  if (!isWhole(top, -P.MAX_SPIN, P.MAX_SPIN) || !isWhole(side, -P.MAX_SPIN, P.MAX_SPIN)) return { error: "bad_spin" };
  const shot = { dx: raw.dx, dy: raw.dy, power: raw.power, top, side };
  if (table.inHand && raw.x !== undefined && raw.y !== undefined) {
    if (!isWhole(raw.x, 0, P.W) || !isWhole(raw.y, 0, P.H) || !P.canPlace(table.balls, raw.x, raw.y, table.inHand)) {
      return { error: "bad_place" };
    }
    shot.x = raw.x;
    shot.y = raw.y;
  } else if (!table.balls[0]) return { error: "place_cue" };
  if (mustCall(table)) {
    if (!isWhole(raw.call, 0, P.POCKETS.length - 1)) return { error: "call_pocket" };
    shot.call = raw.call;
  }
  return { shot };
};

/**
 * Plays a shot for the player whose turn it is. `table` (a match, or the view
 * of one) stays as it is. Returns { error } or { table, outcome, sim }:
 *   from     the balls as they were struck (with the cue ball placed)
 *   potted   [{ ball, pocket }]
 *   foul     null | 'scratch' | 'no_hit' | 'wrong_ball' | 'no_rail' | 'bad_break'
 *   again    the same player shoots again
 *   group    null or the group this shot gave the shooter
 *   rerack   the 8 fell on the break: everything was set up again
 *   winner   null or a seat, with `reason`
 */
const playShot = (before, raw, options) => {
  if (before.phase !== "break" && before.phase !== "play") return { error: "bad_phase" };
  const checked = cleanShot(before, raw);
  if (checked.error) return { error: checked.error };
  const shot = checked.shot;
  const seat = before.turn;
  const them = other(seat);
  const from = copyBalls(before.balls);
  if (shot.x !== undefined) from[0] = [shot.x, shot.y];
  const sim = P.simulate(from, shot, options);
  const table = {
    balls: copyBalls(sim.balls),
    breaker: before.breaker,
    turn: seat,
    phase: "play",
    groups: before.groups.slice(),
    inHand: null,
    shots: before.shots + 1,
    winner: null,
    reason: null,
  };
  const outcome = {
    from,
    shot,
    potted: sim.pots,
    foul: null,
    again: false,
    group: null,
    rerack: false,
    winner: null,
    reason: null,
  };
  const scratch = sim.pots.some((pot) => pot.ball === 0);
  const objects = sim.pots.filter((pot) => pot.ball !== 0);
  const eight = sim.pots.find((pot) => pot.ball === 8);

  if (before.phase === "break") {
    if (eight) {
      // Racked again: by the same player, or by the other one after a foul.
      const breaker = scratch ? them : seat;
      const random = (options && options.random) || Math.random;
      const again = freshTable(breaker, random);
      again.shots = table.shots;
      outcome.rerack = true;
      outcome.foul = scratch ? "scratch" : null;
      outcome.again = !scratch;
      return { table: again, outcome, sim };
    }
    const legal = objects.length > 0 || sim.railed >= 4;
    if (scratch) {
      outcome.foul = "scratch";
      table.inHand = "head";
    }
    if (!legal) {
      outcome.foul = outcome.foul || "bad_break";
      table.phase = "choose";
    }
    outcome.again = !outcome.foul && objects.length > 0;
    if (!outcome.again) table.turn = them;
    return { table, outcome, sim };
  }

  const need = needOf(before, seat);
  if (scratch) outcome.foul = "scratch";
  else if (sim.first === null) outcome.foul = "no_hit";
  else if (!mayHit(need, sim.first)) outcome.foul = "wrong_ball";
  else if (!sim.pots.length && !sim.rail) outcome.foul = "no_rail";

  if (eight) {
    const won = need === "eight" && !outcome.foul && eight.pocket === shot.call;
    table.winner = won ? seat : them;
    table.reason = won ? "eight" : need !== "eight" ? "eight_early" : outcome.foul ? "eight_foul" : "eight_wrong_pocket";
    table.phase = "over";
    outcome.winner = table.winner;
    outcome.reason = table.reason;
    return { table, outcome, sim };
  }

  if (!outcome.foul) {
    if (!table.groups[seat] && objects.length) {
      const group = P.kindOf(objects[0].ball);
      table.groups[seat] = group;
      table.groups[them] = group === "solid" ? "stripe" : "solid";
      outcome.group = group;
    }
    outcome.again = objects.some((pot) => P.kindOf(pot.ball) === table.groups[seat]);
  }
  if (outcome.foul) table.inHand = "table";
  if (!outcome.again) table.turn = them;
  return { table, outcome, sim };
};

const MESSAGES = {
  bad_shot: "That shot isn't possible.",
  bad_power: "Pull the cue back to shoot.",
  bad_aim: "Aim the cue first.",
  bad_spin: "That spin isn't possible.",
  bad_place: "The cue ball can't go there.",
  place_cue: "Put the cue ball on the table first.",
  call_pocket: "Pick a pocket for the 8.",
  bad_phase: "You can't do that now.",
  bad_move: "You can't do that now.",
};
const refuse = (error) => ({ error, message: MESSAGES[error] });

const create = (options, random, round) => Object.assign({ seq: 1 }, freshTable(((round || 1) - 1) % 2, random));

const move = (match, seat, played, random) => {
  if (match.phase === "over" || seat !== match.turn) return refuse("bad_move");
  const type = played && played.type;
  if (type === "choose") {
    if (match.phase !== "choose" || (played.choice !== "play" && played.choice !== "rebreak")) return refuse("bad_move");
    const next =
      played.choice === "rebreak"
        ? Object.assign({ seq: match.seq + 1 }, freshTable(seat, random), { shots: match.shots })
        : Object.assign({}, match, { seq: match.seq + 1, phase: "play", balls: copyBalls(match.balls) });
    return { match: next, event: { type: "choose", seat, choice: played.choice } };
  }
  if (type !== "shot") return refuse("bad_move");
  const result = playShot(match, played, { record: false, random });
  if (result.error) return refuse(result.error);
  return {
    match: Object.assign({ seq: match.seq + 1 }, result.table),
    event: Object.assign({ type: "shot", seat }, result.outcome),
  };
};

/** Everything on a pool table is in the open. */
const view = (match) => ({
  seq: match.seq,
  phase: match.phase,
  turn: match.turn,
  breaker: match.breaker,
  balls: copyBalls(match.balls),
  groups: match.groups.slice(),
  need: [needOf(match, 0), needOf(match, 1)],
  mustCall: mustCall(match),
  inHand: match.inHand,
  shots: match.shots,
  winner: match.winner,
  reason: match.reason,
});

const isSpot = (spot) =>
  spot === null ||
  (Array.isArray(spot) && spot.length === 2 && Number.isFinite(spot[0]) && Number.isFinite(spot[1]) &&
    spot[0] > -P.R && spot[0] < P.W + P.R && spot[1] > -P.R && spot[1] < P.H + P.R);

const load = (saved) => {
  if (!saved || typeof saved !== "object") return null;
  const balls = saved.balls;
  const groups = saved.groups;
  if (!Array.isArray(balls) || balls.length !== P.BALLS || !balls.every(isSpot)) return null;
  if (!Array.isArray(groups) || groups.length !== 2) return null;
  const open = groups[0] === null && groups[1] === null;
  if (!open && !(GROUPS.includes(groups[0]) && GROUPS.includes(groups[1]) && groups[0] !== groups[1])) return null;
  if (!PHASES.includes(saved.phase) || !isWhole(saved.turn, 0, 1) || !isWhole(saved.seq, 1, 1e9)) return null;
  if (![null, "head", "table"].includes(saved.inHand) || !isWhole(saved.shots, 0, 1e9)) return null;
  if (!balls[0] && !saved.inHand && saved.phase !== "over") return null;
  if (!balls[8] && saved.phase !== "over") return null;
  if (saved.phase === "over" && !isWhole(saved.winner, 0, 1)) return null;
  return saved;
};

/** Balls of their own group each player has down; the winner's 8 counts too. */
const scores = (match) =>
  [0, 1].map((seat) => {
    const group = match.groups[seat];
    const down = group ? 7 - leftOf(match.balls, group) : 0;
    return down + (match.winner === seat && match.reason === "eight" ? 1 : 0);
  });

const result = (match) =>
  match.phase === "over" ? { winner: match.winner, reason: match.reason, scores: scores(match) } : null;

/** Where a player is aiming, cleaned, for the others to see; null when it makes no sense. */
const aimProblem = (match, seat, aim) => {
  if (!aim || typeof aim !== "object" || seat !== match.turn) return null;
  if (match.phase !== "break" && match.phase !== "play") return null;
  if (!isWhole(aim.dx, -P.MAX_AIM, P.MAX_AIM) || !isWhole(aim.dy, -P.MAX_AIM, P.MAX_AIM)) return null;
  const clean = { dx: aim.dx, dy: aim.dy, power: 0, top: 0, side: 0 };
  if (isWhole(aim.power, 0, P.MAX_POWER)) clean.power = aim.power;
  if (isWhole(aim.top, -P.MAX_SPIN, P.MAX_SPIN)) clean.top = aim.top;
  if (isWhole(aim.side, -P.MAX_SPIN, P.MAX_SPIN)) clean.side = aim.side;
  if (match.inHand && isWhole(aim.x, 0, P.W) && isWhole(aim.y, 0, P.H)) {
    clean.x = aim.x;
    clean.y = aim.y;
  }
  if (isWhole(aim.call, 0, P.POCKETS.length - 1)) clean.call = aim.call;
  return clean;
};

const poolGame = {
  key: "pool",
  title: "8 Ball Pool",
  seats: 2,
  botClient: true,
  options: () => ({}),
  create,
  actor: (match) => (match.phase === "over" ? null : match.turn),
  move,
  view,
  auto: () => null,
  result,
  scores,
  load,
  barely: (match) => match.shots === 0,
  aimProblem,
};

module.exports = { poolGame, playShot, needOf, mayHit, mustCall, leftOf, MESSAGES };
