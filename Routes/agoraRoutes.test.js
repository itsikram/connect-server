// Who gets the token of a call or of the voice chat in a game.
// Run: node --test Routes/agoraRoutes.test.js
process.env.AGORA_APP_ID = "0".repeat(32);
process.env.AGORA_APP_CERTIFICATE = "1".repeat(32);

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const express = require("express");

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const ANNA = "a1".repeat(12);
const BEN = "b2".repeat(12);
const EVE = "e5".repeat(12);

stub("../middlewares/isAuth", (req, res, next) => {
  req.profile = { _id: req.get("x-me") };
  next();
});
// Every board game (they all have a relay route): Anna and Ben play "game1" of each.
const SOCKETS = path.join(__dirname, "../sockets");
const GAMES = fs
  .readdirSync(SOCKETS)
  .filter((file) => /^\w+Socket\.js$/.test(file) && fs.readFileSync(path.join(SOCKETS, file), "utf8").includes(".attachRelayRoute ="))
  .map((file) => file.replace("Socket.js", ""));
const host = {
  handle: async (action, me, { gameId }) => {
    if (action !== "state" || gameId !== "game1") return { ok: false, error: "not_found" };
    return { ok: true, seat: [ANNA, BEN].indexOf(me) };
  },
};
for (const name of GAMES) stub(`../sockets/${name}Socket`, { hostFor: () => host });

let url;
let server;
test.before(async () => {
  const app = express();
  app.set("io", {});
  app.use(express.json(), require("./agoraRoutes"));
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  url = `http://127.0.0.1:${server.address().port}/token`;
});
test.after(() => server.close());

const token = async (me, channelName, more) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-me": me },
    body: JSON.stringify({ channelName, uid: 7, ...more }),
  });
  return { status: response.status, ...(await response.json()) };
};

test("only the two people of a call get its token", async () => {
  for (const name of [`${ANNA}-${BEN}-mgx1k2`, `${ANNA}-${BEN}`, `${ANNA}_${BEN}`]) {
    for (const me of [ANNA, BEN]) {
      const answer = await token(me, name);
      assert.equal(answer.status, 200);
      assert.ok(answer.token);
      assert.equal(answer.channelName, name);
    }
    const refused = await token(EVE, name);
    assert.equal(refused.status, 403);
    assert.equal(refused.token, undefined);
  }
  assert.equal((await token(ANNA, "my-own-radio")).status, 403);
  assert.equal((await token(ANNA, { toString: 1 })).status, 400);
});

// A new game needs its name in Routes/agoraRoutes.js and hostFor in its socket
// file, or its voice chat stays silent.
test("only the players of a game get the token of its voice chat, in every game", async () => {
  assert.ok(GAMES.length >= 2);
  for (const name of GAMES) {
    assert.ok(fs.readFileSync(path.join(SOCKETS, `${name}Socket.js`), "utf8").includes(".hostFor ="), `${name}Socket.js has no hostFor`);
    assert.equal((await token(BEN, `${name}game1`)).status, 200, name);
    assert.equal((await token(EVE, `${name}game1`)).status, 403, name);
    assert.equal((await token(BEN, `${name}game2`)).status, 403, name);
  }
});

test("nobody asks for tokens without end", async () => {
  const me = "c3".repeat(12);
  const answers = [];
  for (let i = 0; i < 61; i += 1) answers.push((await token(me, `${me}-${BEN}-${i}`)).status);
  assert.deepEqual([...new Set(answers.slice(0, 60))], [200]);
  assert.equal(answers[60], 429);
});
