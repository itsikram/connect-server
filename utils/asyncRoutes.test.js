// Run: node --test utils/asyncRoutes.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
require("./asyncRoutes");
const express = require("express");
const { logAddress } = require("../middlewares/middlewares");

test("a handler that fails gets an answer, a normal one stays as it was", async (t) => {
  const app = express();
  app.get("/async", async () => { throw new Error("broken"); });
  app.get("/empty", () => Promise.reject());
  app.get("/late", async (req, res) => { res.json({ ok: true }); throw new Error("after the answer"); });
  app.get("/sync", () => { throw new Error("broken"); });
  app.get("/fine", async (req, res, next) => next(), (req, res) => res.json({ ok: true }));
  app.use((error, req, res, _next) => res.status(500).json({ message: error.message }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { signal: AbortSignal.timeout(5000), headers: { connection: "close" } });
    return `${res.status} ${await res.text()}`;
  };
  assert.equal(await get("/async"), '500 {"message":"broken"}');
  assert.equal(await get("/empty"), '500 {"message":"The request failed"}');
  assert.equal(await get("/late"), '200 {"ok":true}');
  assert.equal(await get("/sync"), '500 {"message":"broken"}');
  assert.equal(await get("/fine"), '200 {"ok":true}');
});

test("the log names the page, not what is secret in its address", () => {
  assert.equal(logAddress("/api/connect/passcheck?pass=abc"), "/api/connect/passcheck");
  assert.equal(logAddress("/api/auth/reset-password/eyJhb.x.y?a=1"), "/api/auth/reset-password/***");
  assert.equal(logAddress("/api/admin/reset-password/eyJhb.x.y"), "/api/admin/reset-password/***");
  assert.equal(logAddress("/api/post/list"), "/api/post/list");
});
