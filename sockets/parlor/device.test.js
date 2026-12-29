// The website's on-device table (computer and Pass & play) with these rules.
// device.js asks for ./core, so it is run from a copy beside the server's files.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEVICE = path.join(__dirname, "../../../web/src/pages/parlor/lib/device.js");
const skip = fs.existsSync(DEVICE) ? false : "the website's folder is not beside the server";

const load = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parlor-device-"));
  ["core.js", "police.js", "callbreak.js"].forEach((file) =>
    fs.copyFileSync(path.join(__dirname, file), path.join(dir, file)),
  );
  fs.copyFileSync(DEVICE, path.join(dir, "device.js"));
  const loaded = {
    device: require(path.join(dir, "device.js")),
    police: require(path.join(dir, "police.js")).policeGame,
    callbreak: require(path.join(dir, "callbreak.js")).callbreakGame,
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return loaded;
};

/** Like localStorage: only text survives. */
const storageOf = () => {
  let text = "[]";
  return {
    load: () => Promise.resolve(JSON.parse(text)),
    save: (records) => {
      text = JSON.stringify(records);
    },
    records: () => JSON.parse(text),
  };
};

const open = (lib, key, storage) => {
  const table = lib.device.createDeviceTable({
    game: lib[key],
    profileId: "me",
    storage,
    timings: { tickMs: 1, botDelayMs: 0, autoMs: 0 },
  });
  const seen = { state: null, removed: null };
  table.on(`${key}:state`, (state) => {
    const old = seen.state;
    if (!old || old.gameId !== state.gameId || old.epoch !== state.epoch || state.version > old.version) {
      seen.state = state;
    }
  });
  table.on(`${key}:game:removed`, (payload) => (seen.removed = payload));
  const ask = (name, payload) => new Promise((resolve) => table.emit(`${key}:${name}`, payload, resolve));
  return { table, seen, ask };
};

const pause = () => new Promise((resolve) => setTimeout(resolve, 2));

/** Makes the moves of the people until `done`; computers move by the table's clock. */
const play = async (lib, key, at, done) => {
  const game = lib[key];
  for (let i = 0; i < 4000; i += 1) {
    const state = at.seen.state;
    if (done(state)) return state;
    const phase = state.match.phase;
    let move = null;
    if (phase === "reveal" || phase === "roundEnd") move = { type: "next" };
    else if (state.turnSeat !== null && state.mySeats.includes(state.turnSeat)) {
      move = game.bot(state.match, state.turnSeat, "medium", Math.random);
    }
    if (move) {
      const answer = await at.ask("move", { gameId: state.gameId, seq: state.match.seq, move });
      // The table's own clock may have said "next" a moment earlier.
      if (answer.ok) at.seen.state = answer.state;
      else assert.equal(answer.error, "stale", answer.message);
    }
    await pause();
  }
  return assert.fail("the game did not get there");
};

for (const key of ["police", "callbreak"]) {
  for (const mode of ["computer", "local"]) {
    test(`${key}, ${mode}: played on the device, saved and continued`, { skip, timeout: 60000 }, async () => {
      const lib = load();
      const storage = storageOf();
      const first = open(lib, key, storage);
      const seats =
        mode === "computer"
          ? [1, 2, 3].map(() => ({ kind: "bot", level: "easy" }))
          : [1, 2, 3].map((i) => ({ kind: "local", name: `Friend ${i}` }));
      const made = await first.ask(`create`, { seats, options: { rounds: 5 } });
      assert.equal(made.ok, true);
      assert.ok(lib.device.isDeviceGame(made.gameId));
      assert.ok(made.gameId.startsWith(`dev-${key}-`));
      assert.equal(made.state.mode, mode);
      assert.deepEqual(made.state.mySeats, mode === "computer" ? [0] : [0, 1, 2, 3]);
      await pause();

      const halfway = await play(lib, key, first, (s) => s.match.seq >= (key === "police" ? 3 : 20));
      first.table.close();
      assert.equal(storage.records().length, 1);

      const second = open(lib, key, storage);
      const listed = await second.ask("games:get", {});
      assert.equal(listed.games.length, 1);
      assert.equal(listed.games[0].gameId, made.gameId);
      assert.equal(listed.games[0].mode, mode);
      assert.equal(listed.games[0].device, true);
      assert.doesNotMatch(JSON.stringify(listed), /"(match|hands|chits)"/);

      // As the screen opens a game: joining says somebody is looking.
      const back = await second.ask("join", { gameId: made.gameId });
      assert.equal(back.ok, true);
      assert.ok(back.state.match.seq >= halfway.match.seq);
      assert.deepEqual(back.state.match.totals.length, 4);
      second.seen.state = back.state;
      const end = await play(lib, key, second, (s) => s.status === "ended");
      assert.equal(end.match.phase, "over");
      assert.deepEqual(end.result.scores, end.match.totals);
      assert.equal(storage.records()[0].ended, true);
      assert.equal((await second.ask("games:get", {})).games.length, 0);

      const again = await second.ask("rematch", { gameId: made.gameId });
      assert.equal(again.ok, true);
      assert.equal(again.state.status, "playing");
      assert.equal((await second.ask("leave", { gameId: made.gameId })).removed, true);
      assert.equal(storage.records().length, 0);
      second.table.close();
    });
  }

  test(`${key}: a saved game can be deleted without opening it`, { skip }, async () => {
    const lib = load();
    const storage = storageOf();
    const first = open(lib, key, storage);
    const made = await first.ask("create", { seats: [1, 2, 3].map(() => ({ kind: "bot" })) });
    first.table.close();
    const second = open(lib, key, storage);
    await second.ask("leave", { gameId: made.gameId });
    assert.equal(storage.records().length, 0);
    assert.equal((await second.ask("state:get", { gameId: made.gameId })).error, "not_found");
    second.table.close();
  });
}
