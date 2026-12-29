const test = require("node:test");
const assert = require("node:assert/strict");
const { requireSyncSecret } = require("./syncSecret");

const NAMES = ["TEST_SYNC_SECRET", "TEST_SYNC_FALLBACK"];
const check = (headers = {}, body) => {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(answer) { this.body = answer; return this; } };
  let passed = false;
  requireSyncSecret("x-sync-secret", NAMES)({ headers, body, path: "/sync" }, res, () => (passed = true));
  return passed ? "ok" : res.statusCode;
};
test.beforeEach(() => NAMES.forEach((name) => delete process.env[name]));

test("without a secret on the server nobody gets in", () => {
  assert.equal(check({ "x-sync-secret": "" }), 503);
  assert.equal(check({ "x-sync-secret": "undefined" }), 503);
});

test("only the right secret opens the sync address", () => {
  process.env.TEST_SYNC_SECRET = "first";
  process.env.TEST_SYNC_FALLBACK = "second";
  assert.equal(check({ "x-sync-secret": "first" }), "ok");
  assert.equal(check({ authorization: "Bearer first" }), "ok");
  assert.equal(check({ authorization: "Api-Key first" }), "ok");
  assert.equal(check({}, { secret: "first" }), "ok");
  assert.equal(check({ "x-sync-secret": "second" }), 401, "the first variable that is set is the only one");
  for (const wrong of ["", "firs", "first1", "FIRST"]) assert.equal(check({ "x-sync-secret": wrong }), 401);
  assert.equal(check({}, { secret: { toString: "x" } }) === "ok", false);
});
