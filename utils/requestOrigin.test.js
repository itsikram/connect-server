const test = require("node:test");
const assert = require("node:assert/strict");
const { requestOrigin } = require("./requestOrigin");

const req = (headers, protocol = "http") => ({
  protocol,
  get: (name) => headers[name.toLowerCase()],
});

test("a public Host wins over a client-sent X-Forwarded-Host", () => {
  assert.equal(
    requestOrigin(req({ host: "onlinestorefrontsigns.com", "x-forwarded-host": "evil.example" })),
    "https://onlinestorefrontsigns.com",
  );
});

test("behind an internal proxy only the last forwarded host is used", () => {
  assert.equal(
    requestOrigin(req({ host: "127.0.0.1:4000", "x-forwarded-host": "evil.example, api.example.test" })),
    "https://api.example.test",
  );
  assert.equal(
    requestOrigin(req({ host: "internal:4000", "x-forwarded-host": "api.example.test" })),
    "https://api.example.test",
  );
});

test("local development keeps its protocol", () => {
  assert.equal(requestOrigin(req({ host: "localhost:4000" })), "http://localhost:4000");
});

test("malformed hosts give no origin", () => {
  assert.equal(requestOrigin(req({ host: "evil.example/path" })), "");
  assert.equal(requestOrigin(req({})), "");
});
