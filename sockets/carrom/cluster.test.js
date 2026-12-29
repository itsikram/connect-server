// Two API servers (separate processes, like production behind the load
// balancer): each player on their own server, one game between them, over real
// sockets. The chess version of this test is sockets/chess/cluster.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { io: ioClient } = require("socket.io-client");
const { miss } = require("./fixtures/tables");

const HOST = "d".repeat(24);
const GUEST = "e".repeat(24);
const PORT_A = 5161 + Math.floor(Math.random() * 20) * 2;
const PORT_B = PORT_A + 1;
const URL_A = `http://127.0.0.1:${PORT_A}`;
const URL_B = `http://127.0.0.1:${PORT_B}`;

const servers = [];
const startServer = (port, self) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "../ludo/fixtures/peerServer.js")], {
      env: {
        ...process.env,
        PORT: String(port),
        INSTANCE_URL: self,
        PEER_SERVERS: `${URL_A},${URL_B}`,
        LB_INTERNAL_SECRET: "cluster-test",
      },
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

const connect = (url, profile) =>
  new Promise((resolve) => {
    const socket = ioClient(url, { query: { profile }, transports: ["websocket"], forceNew: true });
    socket.latest = null;
    socket.aims = [];
    socket.errors = [];
    socket.on("carrom:state", (state) => {
      if (!socket.latest || state.version > socket.latest.version) socket.latest = state;
    });
    socket.on("carrom:aim", (aim) => socket.aims.push(aim));
    socket.on("carrom:error", (error) => socket.errors.push(error.error));
    socket.on("connect", () => resolve(socket));
  });

const ask = (socket, event, payload) =>
  new Promise((resolve, reject) => {
    socket.timeout(20000).emit(event, payload, (error, answer) => (error ? reject(new Error(`no answer to ${event}`)) : resolve(answer)));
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

test("a carrom game spans two servers: invite, aims, shots, pause, a dropped player, resign, rematch", { timeout: 150000 }, async () => {
  await Promise.all([startServer(PORT_A, URL_A), startServer(PORT_B, URL_B)]);
  const host = await connect(URL_A, HOST);
  let guest = await connect(URL_B, GUEST);
  const invites = [];
  guest.on("carrom:invite", (invite) => invites.push(invite));
  try {
    const { ok, gameId } = await ask(host, "carrom:create", {
      color: "w",
      variant: "points",
      opponent: { kind: "invite", profileId: GUEST, name: "Guest" },
      host: { name: "Host" },
    });
    assert.equal(ok, true);
    await waitFor(() => invites.find((i) => i.gameId === gameId), "the invite on the other server");
    assert.deepEqual((await ask(guest, "carrom:invites:get", {})).invites.map((i) => i.gameId), [gameId]);
    assert.equal((await ask(guest, "carrom:accept", { gameId, connect: { name: "Guest" } })).seat, 1);
    await waitFor(() => host.latest?.status === "playing" && guest.latest?.status === "playing", "the start on both");
    assert.equal(guest.latest.variant, "points");

    const shoot = async (socket, shot) => {
      const other = socket === host ? guest : host;
      const result = await ask(socket, "carrom:shoot", { gameId, shots: socket.latest.shots, ...shot });
      assert.equal(result.ok, true, result.error);
      await waitFor(() => other.latest?.shots === result.state.shots, "the shot on the other board");
      assert.deepEqual(other.latest.pieces, result.state.pieces);
    };

    // The server passes on one aim every 70 ms and drops the others, so a single
    // one may be lost: aim again until it is seen, as a player's screen does.
    const aimUntil = async (socket, aim, seen, label) => {
      const started = Date.now();
      while (!seen()) {
        if (Date.now() - started > 15000) throw new Error(`Timed out waiting for ${label}`);
        await ask(socket, "carrom:aim", { gameId, ...aim });
        await pause(100);
      }
    };

    // The guest sees the host aim, then the shot itself.
    await aimUntil(host, { x: 430, dx: 500, dy: -9987, power: 640 }, () => guest.aims.length, "the aim on the other server");
    assert.deepEqual(guest.aims[0], { gameId, seat: 0, shots: 0, x: 430, dx: 500, dy: -9987, power: 640 });
    await shoot(host, { x: 430, dx: 500, dy: -9987, power: 640 });
    assert.equal(guest.latest.lastAction.shot.power, 640);

    // The guest's aim takes the way through the server that owns the game.
    if (guest.latest.turnSeat !== 1) await shoot(host, miss(0));
    await aimUntil(guest, { x: 612 }, () => host.aims.find((aim) => aim.x === 612 && aim.seat === 1), "the guest's aim");

    // Bad aims, aims out of turn and far too many of them: nobody hears of it.
    host.emit("carrom:aim", { gameId, x: 500 });
    guest.emit("carrom:aim", { gameId, x: "left" });
    guest.emit("carrom:aim", null);
    guest.emit("carrom:aim", { gameId: "nope", x: 500 });
    const before = host.aims.length;
    const answers = await Promise.all(Array.from({ length: 60 }, () => ask(guest, "carrom:aim", { gameId, x: 600 })));
    await pause(50);
    const taken = answers.filter((answer) => answer.ok).length;
    assert.ok(taken < 30, `${taken} aims went on to the game`);
    assert.ok(host.aims.length - before <= taken);
    assert.deepEqual([host.errors, guest.errors], [[], []]);

    await shoot(guest, miss(1));

    await ask(guest, "carrom:pause", { gameId });
    await waitFor(() => host.latest?.paused, "the pause on the host's board");
    assert.equal((await ask(host, "carrom:shoot", { gameId, ...miss(0) })).error, "paused");
    assert.deepEqual(host.errors, ["paused"]);
    await ask(host, "carrom:resume", { gameId });
    await waitFor(() => !guest.latest.paused, "the resume on the guest's board");

    // The guest's connection drops and comes back.
    guest.close();
    await waitFor(() => host.latest.players[1].isOffline, "the guest shown as away");
    guest = await connect(URL_B, GUEST);
    const back = await ask(guest, "carrom:join", { gameId });
    assert.equal(back.seat, 1);
    await waitFor(() => host.latest.players[1].online, "the guest shown as back");
    assert.deepEqual((await ask(guest, "carrom:games:get", {})).games.map((g) => g.gameId), [gameId]);

    // Shots cost the server time, so one connection gets only so many.
    const flood = await Promise.all(Array.from({ length: 40 }, () => ask(host, "carrom:shoot", { gameId, shots: -1, ...miss(0) })));
    const refused = flood.filter((answer) => answer.error === "too_fast").length;
    assert.ok(refused >= 20 && refused < 40, `${refused} of 40 refused`);

    await ask(guest, "carrom:resign", { gameId });
    await waitFor(() => host.latest.status === "ended", "the end");
    assert.equal(host.latest.result.reason, "resigned");
    assert.deepEqual(host.latest.score.wins, [1, 0]);

    await ask(host, "carrom:rematch", { gameId });
    await waitFor(() => guest.latest.rematch, "the rematch offer");
    await ask(guest, "carrom:answer", { gameId, what: "rematch", yes: true });
    await waitFor(() => host.latest.round === 2 && host.latest.players[0].color === "b", "the rematch");
    assert.equal(host.latest.turnSeat, 1);
    assert.equal((await ask(guest, "carrom:join", { gameId: "nope" })).error, "not_found");
  } finally {
    host.close();
    guest.close();
  }
});

test.after(() => {
  servers.forEach((child) => {
    child.removeAllListeners("exit");
    child.kill();
  });
});
