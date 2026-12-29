// The `gamerooms` table of the tests, in memory; two servers can share it.
const makeDatabase = () => {
  const rows = new Map(); // code -> row
  const copy = (row) => (row ? { ...row } : null);
  return {
    rows,
    ready: () => true,
    ensureTable: async () => {},
    byCode: async (code) => copy(rows.get(code)),
    byGame: async (game, gameId) => copy([...rows.values()].find((row) => row.game === game && row.gameId === gameId)),
    async add(row) {
      if (rows.has(row.code) || (await this.byGame(row.game, row.gameId))) return false;
      rows.set(row.code, { ...row, secret: null });
      return true;
    },
    setSecret: async (row) => void (rows.get(row.code).secret = row.secret),
    remove: async (code) => void rows.delete(code),
  };
};

module.exports = { makeDatabase };
