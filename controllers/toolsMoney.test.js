// Rules of coins and of the personal tools that must not get lost.
const assert = require("node:assert/strict");
const test = require("node:test");
const { boughtCoinsLeft, platformFee } = require("./tipsController");
const { validateDoc } = require("./fitnessController");
const { isRealDate, isText } = require("../utils/toolInput");

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const history = (payments, tips) => ({
  transaction: { findMany: async () => payments.map(([minute, coinsAmount]) => ({ coinsAmount, reviewedAt: at(minute) })) },
  tip: { findMany: async () => tips.map(([minute, amountCoins]) => ({ amountCoins, createdAt: at(minute) })) },
});

test("the fee of a tip is rounded up", () => {
  assert.equal(platformFee(4, 20), 1);
  assert.equal(platformFee(1, 20), 1);
  assert.equal(platformFee(100, 20), 20);
  assert.equal(platformFee(1000, 1.1), 11); // 11.000000000000002 in floating point
  assert.equal(platformFee(50, 0), 0);
});

test("only coins that were bought count as bought, in the order things happened", async () => {
  assert.equal(await boughtCoinsLeft(history([], [[1, 50]]), "u"), 0);
  assert.equal(await boughtCoinsLeft(history([[1, 100]], []), "u"), 100);
  assert.equal(await boughtCoinsLeft(history([[1, 100]], [[2, 30]]), "u"), 70);
  // Free coins tipped before buying do not use up what is bought later.
  assert.equal(await boughtCoinsLeft(history([[5, 100]], [[1, 80]]), "u"), 100);
  // 100 bought and 150 tipped: 50 were free, and the next pack counts in full.
  assert.equal(await boughtCoinsLeft(history([[1, 100], [9, 500]], [[2, 150]]), "u"), 500);
});

const meal = { date: new Date(), name: "Rice", calories: 1, proteinG: 1, carbsG: 1, fatG: 1 };
const reminder = { title: "Drink", time: "08:00" };

test("lists and texts of the fitness diary have an end", () => {
  assert.deepEqual(validateDoc("Reminder", { ...reminder, days: [1, 3] }).days, [1, 3]);
  assert.throws(() => validateDoc("Reminder", { ...reminder, days: Array(8).fill(0) }), /Days can have at most 7 entries/);
  assert.throws(() => validateDoc("Reminder", { ...reminder, days: [7] }), /Days is not valid/);
  assert.equal(validateDoc("Meal", { ...meal, foods: [{ name: "Dal" }] }).foods[0].name, "Dal");
  assert.throws(() => validateDoc("Meal", { ...meal, foods: Array(101).fill({}) }), /at most 100 entries/);
  assert.throws(() => validateDoc("Meal", { ...meal, analysis: { x: "x".repeat(20000) } }), /too long/);
  assert.throws(() => validateDoc("Meal", { ...meal, date: new Date("9999-01-01") }), /Date is not valid/);
});

test("a refusal is a sentence for people, without what was sent", () => {
  assert.throws(() => validateDoc("Meal", { ...meal, name: "x".repeat(161) }), { name: "ValidationError", message: "Name can have at most 160 characters." });
  assert.throws(() => validateDoc("Meal", { ...meal, proteinG: "many" }), { message: "Protein g must be a number." });
});

test("types at the door of the tools", () => {
  assert.equal(isText("ok", 2), true);
  for (const value of ["long", 5, null, ["a"], { length: 1 }]) assert.equal(isText(value, 3), false);
  assert.equal(isRealDate(new Date("2026-12-27")), true);
  for (const value of ["nonsense", "+275760-09-13", "0001-01-01"]) assert.equal(isRealDate(new Date(value)), false);
});
