// Chor Police over Socket.IO: the events are in ./parlor/socket.js, the rules in ./parlor/police.js.
const { createParlorSocket } = require("./parlor/socket");
const { policeGame } = require("./parlor/police");

const parlor = createParlorSocket(policeGame);

function policeSocket(io, socket, profileId) {
  parlor.connect(io, socket, profileId);
}
policeSocket.attachRelayRoute = parlor.attachRelayRoute;
policeSocket.hostFor = parlor.hostFor;
policeSocket.clusterFor = parlor.clusterFor;

module.exports = policeSocket;
