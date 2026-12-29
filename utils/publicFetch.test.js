const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { publicGet, assertPublicUrl, isInternalAddress } = require("./publicFetch");

test("internal addresses are recognised in every spelling", () => {
  for (const address of [
    "127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "[::1]", "::ffff:127.0.0.1", "::ffff:7f00:1", "::7f00:1",
    "64:ff9b::7f00:1", "fc00::1", "fd12:3456::1", "fe80::1", "not an address", "",
  ]) assert.equal(isInternalAddress(address), true, address);
  for (const address of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "192.169.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isInternalAddress(address), false, address);
  }
});

test("only plain public web addresses pass", () => {
  for (const url of [
    "http://127.0.0.1:3306/", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data", "file:///etc/passwd", "ftp://example.com/a", "https://user:pw@example.com/", "nothing",
  ]) assert.throws(() => assertPublicUrl(url), { status: 400 }, url);
  assert.equal(assertPublicUrl("https://example.com/a?b=1").href, "https://example.com/a?b=1");
  assert.throws(() => assertPublicUrl("http://example.com/", { httpsOnly: true }), { status: 400 });
});

test("a name that points to this machine is refused when connecting", async () => {
  let asked = 0;
  const server = http.createServer((req, res) => { asked += 1; res.end("secret"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await assert.rejects(publicGet(`http://localhost:${port}/`, { timeout: 3000 }), /cannot be used/);
    assert.equal(asked, 0);
  } finally {
    server.close();
  }
});

test("a redirect to an internal address is refused", async () => {
  const { PUBLIC_ONLY } = require("./publicFetch");
  assert.throws(() => PUBLIC_ONLY.beforeRedirect({ hostname: "127.0.0.1" }), /cannot be used/);
  assert.throws(() => PUBLIC_ONLY.beforeRedirect({ hostname: "[::1]" }), /cannot be used/);
  assert.doesNotThrow(() => PUBLIC_ONLY.beforeRedirect({ hostname: "example.com" }));
});
