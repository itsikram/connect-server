const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { rateLimit, passwordLimit, emailLimit, clientIp } = require("./rateLimit");

// Runs one request through `limiter`; the "route" then answers with `status`.
const send = (limiter, { ip = "1.1.1.1", email, status = 200 } = {}) => {
  const res = new EventEmitter();
  res.headers = {};
  res.set = (name, value) => (res.headers[name] = value);
  res.status = (code) => ((res.statusCode = code), res);
  res.json = (body) => ((res.body = body), res);
  limiter({ headers: { "cf-connecting-ip": ip }, body: { email } }, res, () => {
    res.statusCode = status;
    res.emit("finish");
  });
  return res;
};

test("wrong passwords lock that account for that address only", () => {
  const limiter = passwordLimit();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(send(limiter, { email: "a@x.com", status: 401 }).statusCode, 401);
  }
  const blocked = send(limiter, { email: "A@x.com ", status: 200 });
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers["Retry-After"]) > 0);
  assert.match(blocked.body.message, /15 minutes/);
  assert.equal(send(limiter, { email: "a@x.com", ip: "2.2.2.2" }).statusCode, 200, "owner elsewhere");
  assert.equal(send(limiter, { email: "b@x.com" }).statusCode, 200, "other account, same network");
});

test("successful sign-ins never use up the limit", () => {
  const limiter = passwordLimit();
  for (let i = 0; i < 500; i += 1) {
    assert.equal(send(limiter, { email: "a@x.com", status: 202 }).statusCode, 202);
  }
});

test("one address cannot try many accounts", () => {
  const limiter = passwordLimit();
  for (let i = 0; i < 100; i += 1) send(limiter, { email: `u${i}@x.com`, status: 404 });
  assert.equal(send(limiter, { email: "next@x.com", status: 404 }).statusCode, 429);
});

test("parallel requests cannot pass the limit before the first one answers", () => {
  const limiter = rateLimit({ windowMs: 1000, countStatuses: [401], limits: [{ max: 2, key: () => "k" }] });
  let reached = 0;
  for (let i = 0; i < 5; i += 1) {
    const res = new EventEmitter();
    Object.assign(res, { set() {}, status: () => res, json: () => res });
    limiter({ headers: {} }, res, () => (reached += 1));
  }
  assert.equal(reached, 2);
});

test("the limit ends with its window", () => {
  let time = 0;
  const limiter = rateLimit({ windowMs: 1000, now: () => time, limits: [{ max: 1, key: () => "k" }] });
  assert.equal(send(limiter).statusCode, 200);
  assert.equal(send(limiter).statusCode, 429);
  time = 1001;
  assert.equal(send(limiter).statusCode, 200);
});

test("e-mails to one account are capped whatever the address", () => {
  const limiter = emailLimit();
  for (let i = 0; i < 5; i += 1) send(limiter, { email: "a@x.com", ip: `3.3.3.${i}` });
  assert.equal(send(limiter, { email: "a@x.com", ip: "4.4.4.4" }).statusCode, 429);
});

test("all addresses of one IPv6 connection count as one", () => {
  const ip = (address) => clientIp({ headers: { "cf-connecting-ip": address } });
  assert.equal(ip("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), ip("2001:db8:1:2::1"));
  assert.equal(ip("2001:0DB8:0001:0002::1"), ip("2001:db8:1:2:ffff::"));
  assert.notEqual(ip("2001:db8:1:2::1"), ip("2001:db8:1:3::1"));
  assert.equal(ip("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(ip("1.2.3.4"), "1.2.3.4");
  const limiter = passwordLimit();
  for (let i = 0; i < 10; i += 1) send(limiter, { email: "a@x.com", ip: `2001:db8:1:2::${i + 1}`, status: 401 });
  assert.equal(send(limiter, { email: "a@x.com", ip: "2001:db8:1:2::ffff" }).statusCode, 429);
});

test("non-string emails do not break the limiter", () => {
  assert.equal(send(passwordLimit(), { email: { $ne: null }, status: 404 }).statusCode, 404);
});
