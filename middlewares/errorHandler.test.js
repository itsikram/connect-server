const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const multer = require("multer");
const { apiNotFound, errorHandler, hideInternals } = require("./errorHandler");

const call = async (path, options) => {
  const app = express();
  app.use(express.json());
  app.post("/api/echo", (req, res) => res.json(req.body));
  app.get("/api/boom", () => {
    throw new Error("secret database detail");
  });
  app.post("/api/up", multer({ limits: { fileSize: 4 } }).single("file"), (req, res) => res.json({}));
  app.use("/api", apiNotFound);
  app.use(errorHandler);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
    return { status: res.status, text: await res.text() };
  } finally {
    server.close();
  }
};

test("server errors are hidden from the client", async (t) => {
  t.mock.method(console, "error", () => {});
  const { status, text } = await call("/api/boom");
  assert.equal(status, 500);
  assert.doesNotMatch(text, /secret|at /);
  assert.ok(JSON.parse(text).message);
});

test("bad JSON, unknown routes and oversized files answer in JSON", async () => {
  const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad" };
  assert.deepEqual(await call("/api/echo", json), { status: 400, text: '{"message":"Invalid request"}' });
  assert.deepEqual(await call("/api/nope"), { status: 404, text: '{"message":"Not found"}' });
  const body = new FormData();
  body.append("file", new Blob(["too large"]), "a.txt");
  assert.equal((await call("/api/up", { method: "POST", body })).status, 413);
});

test("failed answers carry no database, network or file texts; other answers and admins are left alone", () => {
  const answer = (status, body, admin) => {
    let sent;
    const res = { statusCode: status, json: (value) => (sent = value) };
    hideInternals({ admin }, res, () => {});
    res.json(body);
    return sent;
  };
  const internal = [
    "Invalid `prisma.user.findFirst()` invocation", "connect ECONNREFUSED 10.0.0.5:3306", "fetch failed",
    "Cannot read properties of undefined (reading 'id')", "ENOENT: no such file, open '/home/app/x.json'",
    "request to https://api.example.com/v1?key=abc failed", "You have an error in your SQL syntax",
  ];
  for (const text of internal) {
    assert.doesNotMatch(JSON.stringify(answer(500, { success: false, message: text, error: { message: text }, stack: "at x.js:1:2" })), /prisma|ECONN|ENOENT|fetch failed|Cannot|https|SQL|at x/, text);
    assert.equal(answer(500, { message: text }, { role: "admin" }).message, text);
  }
  for (const text of ["Unable to send reset email right now. Please try again later.", "The download did not finish", "Every seat is taken"]) {
    assert.equal(answer(503, { message: text, code: "x" }).message, text);
  }
  assert.deepEqual(answer(200, { message: "SQL is a language" }), { message: "SQL is a language" });
  assert.deepEqual(answer(400, { message: "Invalid URL" }), { message: "Invalid URL" });
});
