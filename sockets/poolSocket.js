// 8 Ball Pool over Socket.IO: the events are in ./parlor/socket.js, the rules in ./parlor/pool.js.
const { createParlorSocket } = require("./parlor/socket");
const { poolGame } = require("./parlor/pool");

const parlor = createParlorSocket(poolGame);

function poolSocket(io, socket, profileId) {
  parlor.connect(io, socket, profileId);
}
poolSocket.attachRelayRoute = parlor.attachRelayRoute;
poolSocket.hostFor = parlor.hostFor;
poolSocket.clusterFor = parlor.clusterFor;

module.exports = poolSocket;
