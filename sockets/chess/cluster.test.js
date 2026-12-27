// Two API servers (separate processes, like production behind the load
// balancer): each player on their own server, one game between them, over real
// sockets. The Ludo version of this test is sockets/ludo/cluster.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { io: ioClient } = require("socket.io-client");

const HOST = "d".repeat(24);
const GUEST = "e".repeat(24);
// Not from 5060 on: fetch refuses 5060 and 5061 (SIP) as "bad port".
const PORT_A = 5101 + Math.floor(Math.random() * 20) * 2;
const PORT_B = PORT_A + 1;
const URL_A = `http://127.0.0.1:${PORT_A}`;
const URL_B = `http://127.0.0.1:${PORT_B}`;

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
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("READY")) resolve(child);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}: ${output}`)));
    setTimeout(() => reject(new Error(`server did not start: ${output}`)), 20000);
  });

const connect = (url, profile) =>
  new Promise((resolve) => {
    const socket = ioClient(url, { query: { profile }, transports: ["websocket"], forceNew: true });
    socket.latest = null;
    socket.on("chess:state", (state) => {
      if (!socket.latest || state.version > socket.latest.version) socket.latest = state;
    });
    socket.on("connect", () => resolve(socket));
  });

const ask = (socket, event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));

const waitFor = async (predicate, label, timeout = 15000) => {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("a chess game spans two servers: invite, moves, pause, a dropped player, mate, rematch", { timeout: 90000 }, async () => {
  const servers = await Promise.all([startServer(PORT_A, URL_A), startServer(PORT_B, URL_B)]);
  const host = await connect(URL_A, HOST);
  let guest = await connect(URL_B, GUEST);
  const invites = [];
  guest.on("chess:invite", (invite) => invites.push(invite));
  try {
    const { ok, gameId } = await ask(host, "chess:create", {
      color: "w",
      opponent: { kind: "invite", profileId: GUEST, name: "Guest" },
      host: { name: "Host" },
    });
    assert.equal(ok, true);
    await waitFor(() => invites.find((i) => i.gameId === gameId), "the invite on the other server");
    assert.deepEqual((await ask(guest, "chess:invites:get", {})).invites.map((i) => i.gameId), [gameId]);
    assert.equal((await ask(guest, "chess:accept", { gameId, connect: { name: "Guest" } })).seat, 1);
    await waitFor(() => host.latest?.status === "playing" && guest.latest?.status === "playing", "the start on both");

    const move = async (socket, from, to) => {
      const other = socket === host ? guest : host;
      const result = await ask(socket, "chess:move", { gameId, from, to });
      assert.equal(result.ok, true, `${from}${to} ${result.error}`);
      await waitFor(() => other.latest?.ply === result.state.ply, `${from}${to} on the other board`);
    };
    await move(host, "f2", "f3");
    await move(guest, "e7", "e5");

    await ask(guest, "chess:pause", { gameId });
    await waitFor(() => host.latest?.paused, "the pause on the host's board");
    assert.equal((await ask(host, "chess:move", { gameId, from: "g2", to: "g4" })).error, "paused");
    await ask(host, "chess:resume", { gameId });
    await waitFor(() => !guest.latest.paused, "the resume on the guest's board");

    // The guest's connection drops and comes back.
    guest.close();
    await waitFor(() => host.latest.players[1].isOffline, "the guest shown as away");
    guest = await connect(URL_B, GUEST);
    const back = await ask(guest, "chess:join", { gameId });
    assert.equal(back.seat, 1);
    await waitFor(() => host.latest.players[1].online, "the guest shown as back");
    assert.deepEqual((await ask(guest, "chess:games:get", {})).games.map((g) => g.gameId), [gameId]);

    await move(host, "g2", "g4");
    await move(guest, "d8", "h4");
    assert.equal(host.latest.result.reason, "checkmate");
    assert.deepEqual(host.latest.score.wins, [0, 1]);

    await ask(host, "chess:rematch", { gameId });
    await waitFor(() => guest.latest.rematch, "the rematch offer");
    await ask(guest, "chess:answer", { gameId, what: "rematch", yes: true });
    await waitFor(() => host.latest.round === 2 && host.latest.players[0].color === "b", "the rematch");
    assert.equal((await ask(guest, "chess:join", { gameId: "nope" })).error, "not_found");
  } finally {
    host.close();
    guest.close();
    servers.forEach((child) => {
      child.removeAllListeners("exit");
      child.kill();
    });
  }
});
