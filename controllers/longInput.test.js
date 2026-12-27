// One request with a very long text must not keep the server busy.
// Run: node --test controllers/longInput.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET_KEY = process.env.JWT_SECRET_KEY || "test-only-key";
const auth = require("./authControllers");
const portfolio = require("./portfolioController");
const { cleanCaption } = require("../services/fbDownloadService");

const LONG = 1000000;
const NO_ADDRESS = `a@${".".repeat(LONG)}@`;
const call = (handler, body) =>
  new Promise((resolve, reject) => {
    const res = { status(code) { this.code = code; return this; }, json(answer) { resolve({ status: this.code, ...answer }); } };
    Promise.resolve(handler({ body, headers: {}, profile: { _id: "p", user: { _id: "u" } } }, res, reject)).catch(reject);
  });

test("a very long address or caption is answered at once", async () => {
  const began = Date.now();
  assert.equal((await call(portfolio.sendContactMessage, { name: "Ann", email: NO_ADDRESS, message: "Hi" })).status, 400);
  assert.equal((await call(auth.changeEmail, { email: NO_ADDRESS })).status, 400);
  assert.equal((await call(auth.changeEmail, { email: "" })).status, 400);
  assert.equal(cleanCaption(`${" ".repeat(LONG)}x`), "");
  assert.equal(cleanCaption("Two  \t\r\nlines \n\n\n\nof text "), "Two\nlines\n\nof text");
  assert.ok(Date.now() - began < 2000);
});
