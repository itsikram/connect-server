// The table games by their key, for the server's host.
"use strict";

const { policeGame } = require("./police");
const { callbreakGame } = require("./callbreak");

const GAMES = {
  police: policeGame,
  callbreak: callbreakGame,
  // Read on first use, so the card and chit games load without the pool table.
  get pool() {
    return require("./pool").poolGame;
  },
};

module.exports = { GAMES };
