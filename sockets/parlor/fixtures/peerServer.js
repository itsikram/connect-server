// Test fixture: one API server with two stand-in table games, wired like
// index.js (peer socket adapter + internal relay routes). ../cluster.test.js
// runs two of these as separate processes.
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { attachPeerAdapter, attachPeerRelayRoute } = require("../../../utils/peerSocketAdapter");
// No database here: nobody blocked anybody (before the sockets are loaded).
Object.assign(require("../../ludo/store"), { isBlockedBetween: async () => false, blockedAround: async () => [] });
const { createParlorSocket } = require("../socket");
const { standIn, aimingGame } = require("./standIn");

const games = [createParlorSocket(standIn("police", 4)), createParlorSocket(aimingGame())];
const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
attachPeerAdapter(io);
io.on("connection", (socket) => games.forEach((game) => game.connect(io, socket, socket.handshake.query?.profile)));
attachPeerRelayRoute(app, io);
games.forEach((game) => game.attachRelayRoute(app, io));
server.listen(Number(process.env.PORT), () => {
  process.stdout.write("READY\n");
});
