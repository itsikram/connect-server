// The iPhone profile download: complete, valid for iOS, and not tied to the database.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const express = require("express");
const compression = require("compression");
const { mountIosProfile, readIosProfile, isUsableProfile } = require("./iosProfile");

const file = fs.readFileSync(path.join(__dirname, "../public/connect.mobileconfig"));

let base;
let server;
test.before(async () => {
  const app = express();
  app.use(compression({ threshold: 1024 }));
  mountIosProfile(app);
  // What every /api route answers while MySQL is down
  app.use("/api", (req, res) => res.status(503).json({ error: "Database unavailable" }));
  server = http.createServer(app).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

test("the profile is served in full while the database is down", async () => {
  assert.equal((await fetch(`${base}/api/connect/`)).status, 503);
  for (const url of ["/api/connect/ios-profile", "/connect.mobileconfig"]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get("content-type"), "application/x-apple-aspen-config");
    assert.equal(res.headers.get("content-length"), String(file.length));
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(file), url);
  }
});

test("index.js mounts the profile before the database check", () => {
  const index = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
  const mounted = index.indexOf("mountIosProfile(app)");
  assert.ok(mounted > 0 && mounted < index.indexOf("if (isMySQLReady()) return next();"));
});

test("PayloadVersion is 1 everywhere: Apple allows no other value", () => {
  for (const name of ["connect.mobileconfig", "connect.unsigned.mobileconfig"]) {
    const xml = fs.readFileSync(path.join(__dirname, "../public", name), "utf8");
    const versions = [...xml.matchAll(/<key>PayloadVersion<\/key>\s*<integer>(\d+)<\/integer>/g)].map((m) => m[1]);
    assert.deepEqual(versions, ["1", "1"], name);
  }
});

test("a cut-off or mangled file is skipped for a good one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ios-profile-test-"));
  try {
    fs.writeFileSync(path.join(dir, "connect.mobileconfig"), file.subarray(0, 20000));
    assert.equal(readIosProfile([dir]), null);
    fs.writeFileSync(path.join(dir, "connect.unsigned.mobileconfig"), file);
    assert.ok(readIosProfile([dir]).equals(file));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(isUsableProfile(Buffer.from([0x30, 0x82, 0x01, 0x02, 0x03])), true);
  assert.equal(isUsableProfile(Buffer.from([0x30, 0x82, 0xef, 0xbf, 0xbd])), false);
});
