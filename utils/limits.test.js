const test = require("node:test");
const assert = require("node:assert/strict");
const { createLimit } = require("./limits");

test("each key has its own number of attempts, and refused ones are not counted", () => {
  let time = 0;
  const take = createLimit({ windowMs: 1000, max: 3, now: () => time });
  assert.deepEqual([take("a"), take("a"), take("a"), take("a"), take("a")], [true, true, true, false, false]);
  assert.equal(take("b"), true);
  time = 1001; // measured from the first attempt, however often it was refused
  assert.equal(take("a"), true);
});

test("an amount larger than what is left is refused as a whole", () => {
  const take = createLimit({ windowMs: 1000, max: 10, now: () => 0 });
  assert.equal(take("a", 8), true);
  assert.equal(take("a", 3), false);
  assert.equal(take("a", 2), true);
});

test("many different keys cannot fill the memory", () => {
  const take = createLimit({ windowMs: 60000, max: 1, now: () => 0 });
  for (let i = 0; i < 50000; i += 1) assert.equal(take(`key-${i}`), true);
  assert.equal(take("key-49999"), false, "the newest keys are still known");
  assert.equal(take("key-0"), true, "the oldest had to go");
});
