// Test fixture: one API server with only the board game sockets, wired like
// index.js (peer socket adapter + internal relay routes). cluster.test.js runs
// two of these as separate processes to play a game across servers.
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { attachPeerAdapter, attachPeerRelayRoute } = require("../../../utils/peerSocketAdapter");
// No database here: nobody blocked anybody (before the sockets are loaded).
Object.assign(require("../store"), { isBlockedBetween: async () => false, blockedAround: async () => [] });
const ludoSocket = require("../../ludoSocket");
const chessSocket = require("../../chessSocket");
const carromSocket = require("../../carromSocket");

const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
attachPeerAdapter(io);
io.on("connection", (socket) => {
  ludoSocket(io, socket, socket.handshake.query?.profile);
  chessSocket(io, socket, socket.handshake.query?.profile);
  carromSocket(io, socket, socket.handshake.query?.profile);
});
attachPeerRelayRoute(app, io);
ludoSocket.attachRelayRoute(app, io);
chessSocket.attachRelayRoute(app, io);
carromSocket.attachRelayRoute(app, io);
server.listen(Number(process.env.PORT), () => {
  process.stdout.write("READY\n");
});
