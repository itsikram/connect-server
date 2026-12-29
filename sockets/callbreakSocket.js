// Call Break over Socket.IO: the events are in ./parlor/socket.js, the rules in ./parlor/callbreak.js.
const { createParlorSocket } = require("./parlor/socket");
const { callbreakGame } = require("./parlor/callbreak");

const parlor = createParlorSocket(callbreakGame);

function callbreakSocket(io, socket, profileId) {
  parlor.connect(io, socket, profileId);
}
callbreakSocket.attachRelayRoute = parlor.attachRelayRoute;
callbreakSocket.hostFor = parlor.hostFor;
callbreakSocket.clusterFor = parlor.clusterFor;

module.exports = callbreakSocket;
