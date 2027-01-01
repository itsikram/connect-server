// Who gets the bug button: the real routes, controller and list; database and
// sign-in stubbed. Run: node --test Routes/bugReportRoutes.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const express = require("express");

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

const rows = new Map(); // profile -> allowed
const OTHER = "0123456789abcdef01234567";
let broken = false;
const prisma = {
  $executeRawUnsafe: async (query, id, allowed) => {
    if (broken) throw new Error("no database");
    if (query.startsWith("INSERT IGNORE")) {
      if (!rows.has(id)) rows.set(id, 1);
    } else if (query.startsWith("INSERT INTO")) rows.set(id, allowed);
    return 1;
  },
  $queryRawUnsafe: async () => [...rows].filter(([, allowed]) => allowed).map(([profile]) => ({ profile })),
  profile: {
    findMany: async ({ where }) => where.id.in.map((id) => ({ id, fullName: `User ${id}` })).reverse(),
    findUnique: async ({ where }) => (where.id.startsWith("f") ? null : { id: where.id }),
  },
};
const { isValidId } = require("../utils/objectId");
stub("../utils/db.js", { prisma, isValidId });
stub("../middlewares/isAuth.js", (req, res, next) => {
  if (!req.headers.authorization) return res.status(401).json({});
  req.profile = { id: req.headers.authorization };
  return next();
});

const controller = require("../controllers/bugReportersController");
const { FIRST_PEOPLE } = require("../utils/bugReporters");
const app = express();
app.use("/api/bug-reports", require("./bugReportRoutes"));
app.get("/admin", controller.listPeople);
app.put("/admin/:id", controller.changePerson);
app.delete("/admin/:id", controller.changePerson);
app.use((_error, _req, res, _next) => res.status(500).json({}));
const server = http.createServer(app);
test.before(() => new Promise((done) => server.listen(0, "127.0.0.1", done)));
test.after(() => server.close());

const call = async (method, url, who) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method,
    headers: who ? { authorization: who } : {},
  });
  return { status: response.status, body: await response.json() };
};
const access = async (who) => (await call("GET", "/api/bug-reports/access", who)).body;
const ids = (reply) => reply.body.people.map((person) => person.id);

test("a database fault is not remembered", async () => {
  broken = true;
  assert.equal((await call("GET", "/api/bug-reports/access", OTHER)).status, 500);
  broken = false;
});

test("the first people have it, others do not, and it needs a sign-in", async () => {
  assert.equal((await call("GET", "/api/bug-reports/access")).status, 401);
  for (const id of FIRST_PEOPLE) assert.deepEqual(await access(id), { allowed: true });
  assert.deepEqual(await access(OTHER), { allowed: false });
  assert.deepEqual(ids(await call("GET", "/admin")), FIRST_PEOPLE);
});

test("adding and taking off counts at once", async () => {
  assert.deepEqual(ids(await call("PUT", `/admin/${OTHER}`)), [...FIRST_PEOPLE, OTHER]);
  assert.deepEqual(await access(OTHER), { allowed: true });
  assert.deepEqual(ids(await call("DELETE", `/admin/${OTHER}`)), FIRST_PEOPLE);
  assert.deepEqual(await access(OTHER), { allowed: false });
});

test("a first person taken off is not put back by a restart", async () => {
  await call("DELETE", `/admin/${FIRST_PEOPLE[1]}`);
  delete require.cache[require.resolve("../utils/bugReporters")];
  const again = require("../utils/bugReporters");
  assert.deepEqual(await again.allowedIds(), [FIRST_PEOPLE[0]]);
});

test("only real profiles can be added", async () => {
  assert.equal((await call("PUT", "/admin/nonsense")).status, 400);
  assert.equal((await call("PUT", `/admin/${"f".repeat(24)}`)).status, 404);
});
