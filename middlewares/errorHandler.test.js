const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const multer = require("multer");
const { apiNotFound, errorHandler } = require("./errorHandler");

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
