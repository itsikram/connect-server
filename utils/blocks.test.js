const test = require("node:test");
const assert = require("node:assert/strict");

let blocks = [{ profile: "ann", blocked: "bob" }, { profile: "eve", blocked: "ann" }, { profile: "eve", blocked: "bob" }];
let down = false;
const fits = (row, { OR }) => OR.some((rule) => Object.entries(rule).every(([key, value]) => row[key] === value));
const rows = (where) => {
  if (down) throw new Error("database down");
  return blocks.filter((row) => fits(row, where));
};
const path = require.resolve("./db");
require.cache[path] = {
  id: path, filename: path, loaded: true,
  exports: { prisma: { block: { count: async ({ where }) => rows(where).length, findMany: async ({ where }) => rows(where) } } },
};
const { isBlockedBetween, blockedAround } = require("./blocks");

test("a block counts in both directions", async () => {
  assert.equal(await isBlockedBetween("ann", "bob"), true);
  assert.equal(await isBlockedBetween("bob", "ann"), true);
  assert.equal(await isBlockedBetween("ann", "carl"), false);
  assert.equal(await isBlockedBetween("ann", "ann"), false);
  assert.deepEqual((await blockedAround("ann")).sort(), ["bob", "eve"]);
  assert.deepEqual(await blockedAround(""), []);
});

test("when the database cannot answer, it is an error and not a free pass", async () => {
  down = true;
  await assert.rejects(isBlockedBetween("ann", "bob"));
  await assert.rejects(blockedAround("ann"));
});
