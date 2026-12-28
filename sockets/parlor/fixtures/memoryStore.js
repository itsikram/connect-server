// The database of the tests: saved games, names, blocks and the bell, in memory.
const makeStore = () => {
  const rows = new Map();
  const blocks = new Set(); // "a:b"
  const notified = [];
  const cleared = [];
  const copy = (value) => JSON.parse(JSON.stringify(value));
  return {
    rows,
    blocks,
    notified,
    cleared,
    writes: 0,
    reads: 0,
    down: false,
    ready: () => true,
    isProfileId: (id) => /^[0-9a-f]{24}$/.test(id),
    async isBlockedBetween(a, b) {
      if (this.down) throw new Error("the database is away");
      return blocks.has(`${a}:${b}`) || blocks.has(`${b}:${a}`);
    },
    blockedAround: async (me) =>
      [...blocks].map((pair) => pair.split(":")).filter((pair) => pair.includes(me)).map(([a, b]) => (a === me ? b : a)),
    async saveGame(record) {
      this.writes += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      rows.set(record.gameId, copy(record));
      return true;
    },
    async loadGame(gameId) {
      this.reads += 1;
      return rows.has(gameId) ? copy(rows.get(gameId)) : null;
    },
    deleteGame: async (gameId) => rows.delete(gameId),
    listGamesForPlayer: async (pid) => [...rows.values()].filter((row) => !row.ended && row.playerProfileIds.includes(pid)).map(copy),
    loadProfiles: async (ids) => new Map(ids.map((id) => [id, { fullName: `User ${id[0]}`, profilePic: `https://img/${id[0]}.png` }])),
    notifyInvite: async (_io, invite) => notified.push(invite),
    clearInviteNotifications: async (...args) => cleared.push(args),
  };
};

module.exports = { makeStore };
