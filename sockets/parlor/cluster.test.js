// Two API servers (separate processes, like production behind the load
// balancer): four players of one table on both of them, over real sockets.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { io: ioClient } = require("socket.io-client");

const PEOPLE = ["a", "b", "c", "d"].map((letter) => letter.repeat(24));
const PORT_A = 5261 + Math.floor(Math.random() * 20) * 2;
const PORT_B = PORT_A + 1;
const URL_A = `http://127.0.0.1:${PORT_A}`;
const URL_B = `http://127.0.0.1:${PORT_B}`;

const servers = [];
const startServer = (port, self) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "fixtures/peerServer.js")], {
      env: { ...process.env, PORT: String(port), INSTANCE_URL: self, PEER_SERVERS: `${URL_A},${URL_B}`, LB_INTERNAL_SECRET: "cluster-test" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    servers.push(child);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("READY")) resolve();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}: ${output}`)));
    setTimeout(() => reject(new Error(`server did not start: ${output}`)), 60000).unref(); // a busy PC takes long
  });

const connect = (url, profile, key) =>
  new Promise((resolve) => {
    const socket = ioClient(url, { query: { profile }, transports: ["websocket"], forceNew: true });
    socket.latest = null;
    socket.heard = []; // everything this player was ever sent
    socket.onAny((event, payload) => {
      socket.heard.push([event, payload]);
      if (event !== `${key}:state`) return;
      if (!socket.latest || socket.latest.epoch !== payload.epoch || payload.version > socket.latest.version) socket.latest = payload;
    });
    socket.on("connect", () => resolve(socket));
  });

const ask = (socket, event, payload) =>
  new Promise((resolve, reject) => {
    socket.timeout(20000).emit(event, payload, (error, answer) => {
      if (error) return reject(new Error(`no answer to ${event}`));
      socket.heard.push([event, answer]);
      return resolve(answer);
    });
  });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, label, timeout = 15000) => {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await pause(10);
  }
};

test.before(() => Promise.all([startServer(PORT_A, URL_A), startServer(PORT_B, URL_B)]));
test.after(() => {
  servers.forEach((child) => {
    child.removeAllListeners("exit");
    child.kill();
  });
});

test("four players on two servers: invites, turns, a second tab, a dropped player, rematch; secrets stay home", { timeout: 150000 }, async () => {
  const urls = [URL_A, URL_B, URL_A, URL_B];
  const players = [];
  for (let i = 0; i < 4; i += 1) players.push(await connect(urls[i], PEOPLE[i], "police"));
  const open = [...players];
  try {
    const made = await ask(players[0], "police:create", { seats: PEOPLE.slice(1).map((profileId) => ({ kind: "invite", profileId })) });
    assert.equal(made.ok, true, made.error);
    const { gameId } = made;
    for (let i = 1; i < 4; i += 1) {
      await waitFor(() => players[i].heard.some(([event]) => event === "police:invite"), `invite ${i}`);
      assert.deepEqual((await ask(players[i], "police:invites:get", {})).invites.map((one) => one.gameId), [gameId]);
      assert.equal((await ask(players[i], "police:accept", { gameId })).seat, i);
    }
    await waitFor(() => players.every((p) => p.latest?.status === "playing"), "the start on all four");

    const move = async (seat, extra) => {
      const result = await ask(players[seat], "police:move", { gameId, seq: players[seat].latest.match.seq, move: { type: "play", ...extra } });
      assert.equal(result.ok, true, result.error);
      await waitFor(() => players.every((p) => p.latest.match.seq === result.state.match.seq), "the move everywhere");
    };
    for (const seat of [0, 1, 2, 3]) await move(seat);
    assert.equal((await ask(players[1], "police:move", { gameId, move: { type: "play" } })).error, "not_your_turn");

    // A second tab of the second player sees the same; closing it changes nothing.
    const tab = await connect(URL_A, PEOPLE[1], "police");
    open.push(tab);
    await ask(tab, "police:join", { gameId });
    await move(0);
    await waitFor(() => tab.latest?.match.seq === players[1].latest.match.seq, "the move on the second tab");
    tab.close();
    await pause(200);
    assert.equal(players[0].latest.players[1].online, true);

    players[3].close();
    await waitFor(() => players[0].latest.players[3].isOffline, "the fourth shown as away");
    const before = players[3].heard;
    players[3] = await connect(URL_B, PEOPLE[3], "police");
    players[3].heard.push(...before);
    open.push(players[3]);
    assert.equal((await ask(players[3], "police:join", { gameId })).seat, 3);
    await waitFor(() => players[0].latest.players[3].online, "the fourth shown as back");
    assert.deepEqual((await ask(players[3], "police:games:get", {})).games.map((one) => one.gameId), [gameId]);

    await move(1, { win: true });
    assert.equal(players[2].latest.status, "ended");
    const secrets = players.map((p, seat) => p.latest.match.secrets[seat]);

    await ask(players[0], "police:rematch", { gameId });
    for (let i = 1; i < 4; i += 1) {
      await waitFor(() => players[i].latest.rematch, "the rematch offer");
      assert.equal((await ask(players[i], "police:answer", { gameId, what: "rematch", yes: true })).ok, true);
    }
    await waitFor(() => players.every((p) => p.latest.round === 2 && p.latest.status === "playing"), "the rematch");
    const all = secrets.concat(players.map((p, seat) => p.latest.match.secrets[seat]));
    players.forEach((p, seat) => {
      const text = JSON.stringify(p.heard);
      all.forEach((word, index) => assert.equal(text.includes(word), index % 4 === seat, `seat ${seat}, secret ${index}`));
    });
    assert.equal((await ask(players[1], "police:join", { gameId: "nope" })).error, "not_found");
  } finally {
    open.forEach((socket) => socket.close());
  }
});

test("aims and the end of a game for two cross the servers", { timeout: 100000 }, async () => {
  const host = await connect(URL_A, PEOPLE[0], "pool");
  const guest = await connect(URL_B, PEOPLE[1], "pool");
  try {
    // Several games, so that each server owns some of them.
    for (let round = 0; round < 4; round += 1) {
      const { gameId } = await ask(host, "pool:create", { seats: [{ kind: "invite", profileId: PEOPLE[1] }] });
      assert.equal((await ask(guest, "pool:accept", { gameId })).seat, 1);
      const seen = () => guest.heard.find(([event, one]) => event === "pool:aim" && one.gameId === gameId);
      const started = Date.now();
      while (!seen()) {
        assert.ok(Date.now() - started < 15000, "no aim on the other server");
        await ask(host, "pool:aim", { gameId, aim: { dx: 7 } });
        await pause(100);
      }
      assert.deepEqual(seen()[1].aim, { dx: 7 });
      assert.equal((await ask(guest, "pool:resign", { gameId })).ok, true);
      await waitFor(() => host.latest?.gameId === gameId && host.latest.status === "ended", "the end");
      assert.equal(host.latest.result.winner, 0);
      await pause(200); // within the moves one connection may send
    }
  } finally {
    host.close();
    guest.close();
  }
});
