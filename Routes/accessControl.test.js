// Every route that changes data or exposes private data must have a login
// check in its middleware chain. These tests read the Express routers
// directly, so they need no database or running server.
const assert = require("node:assert/strict");
const test = require("node:test");

const isAuth = require("../middlewares/isAuth");
const isAdminAuth = require("../middlewares/isAdminAuth");
const isAdminRole = require("../middlewares/isAdminRole");
const canCreateAdmin = require("../middlewares/canCreateAdmin");
const { isModeratorRole } = isAdminRole;

const routesOf = (router) =>
  router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route.methods).map((method) => ({
        method: method.toUpperCase(),
        path: layer.route.path,
        handlers: layer.route.stack.map((entry) => entry.handle),
      })),
    );

const findRoute = (router, method, path) => {
  const route = routesOf(router).find((r) => r.method === method && r.path === path);
  assert.ok(route, `${method} ${path} should exist`);
  return route;
};

const hasAny = (route, guards) => route.handlers.some((handler) => guards.includes(handler));

test("every admin API route requires an admin login, except the login and recovery flow", () => {
  const adminRoutes = require("./adminRoutes");
  const publicRoutes = new Set([
    "POST /login",
    "POST /forgot-password",
    "POST /reset-password/:token",
    "POST /delete", // deletes the caller's own admin account; needs its email and password
    "GET /gdrive/callback", // Google redirects here; a signed state authenticates it
  ]);
  const guards = [isAdminAuth, isAdminRole, isModeratorRole, canCreateAdmin];

  const routes = routesOf(adminRoutes);
  assert.ok(routes.length > 50, "admin routes should load");
  const unguarded = routes
    .filter((route) => !publicRoutes.has(`${route.method} ${route.path}`))
    .filter((route) => !hasAny(route, guards))
    .map((route) => `${route.method} ${route.path}`);
  assert.deepEqual(unguarded, []);
});

test("a viewer changes nothing, and a moderator only removes content and handles reports", () => {
  const changes = routesOf(require("./adminRoutes"))
    .filter((route) => route.method !== "GET")
    .map((route) => ({ name: `${route.method} ${route.path}`, route }))
    .filter(({ name }) => !["POST /login", "POST /forgot-password", "POST /reset-password/:token", "POST /delete"].includes(name));
  assert.deepEqual(changes.filter(({ route }) => !hasAny(route, [isAdminRole, isModeratorRole, canCreateAdmin])).map(({ name }) => name), []);
  assert.deepEqual(changes.filter(({ route }) => hasAny(route, [isModeratorRole])).map(({ name }) => name).sort(), [
    "DELETE /posts/:id",
    "DELETE /stories/:id",
    "DELETE /watches/:id",
    "POST /posts/bulk-delete",
    "POST /reports/bulk-status",
    "POST /stories/bulk-delete",
    "POST /watches/bulk-delete",
    "PUT /reports/:id/status",
  ]);
});

test("account-changing admin routes need the admin role, not just any admin login", () => {
  const adminRoutes = require("./adminRoutes");
  for (const [method, path] of [
    ["PUT", "/profile/:id"],
    ["DELETE", "/profile/:id"],
    ["POST", "/profile/:id/set-password"],
  ]) {
    assert.ok(hasAny(findRoute(adminRoutes, method, path), [isAdminRole]), `${method} ${path}`);
  }
  assert.ok(hasAny(findRoute(adminRoutes, "POST", "/signup"), [canCreateAdmin]), "POST /signup");
});

test("storage, APK, server and AI settings changes need the admin role", () => {
  const adminRoutes = require("./adminRoutes");
  for (const [method, path] of [
    ["POST", "/cloudinary/resources/delete"],
    ["PUT", "/ai-settings"],
    ["POST", "/ai-settings/test"],
    ["PUT", "/server-settings"],
    ["POST", "/server-settings/check"],
    ["PUT", "/gdrive"],
    ["POST", "/gdrive/connect"],
    ["PATCH", "/gdrive/accounts/:name"],
    ["DELETE", "/gdrive/accounts/:name"],
    ["POST", "/gdrive/migrate-cloudinary"],
    ["POST", "/apk/upload-session"],
    ["POST", "/apk/complete"],
    ["POST", "/apk/from-url"],
    ["POST", "/apk/versions/:id/latest"],
    ["DELETE", "/apk/versions/:id"],
  ]) {
    assert.ok(hasAny(findRoute(adminRoutes, method, path), [isAdminRole]), `${method} ${path}`);
  }
});

test("app-wide settings and paid phone calls are admin only", () => {
  const connectRoutes = require("./connectRoutes");
  assert.ok(hasAny(findRoute(connectRoutes, "PUT", "/"), [isAdminRole]), "PUT /api/connect");
  assert.ok(hasAny(findRoute(connectRoutes, "POST", "/phone-call"), [isAdminRole]), "POST /api/connect/phone-call");
  assert.ok(!hasAny(findRoute(connectRoutes, "GET", "/"), [isAdminRole]), "reading the app config stays public");
});

test("call tokens and admin uploads need a login", () => {
  assert.ok(hasAny(findRoute(require("./agoraRoutes"), "POST", "/token"), [isAuth]), "POST /api/agora/token");
  assert.ok(hasAny(findRoute(require("./uploadRoute"), "POST", "/admin"), [isAdminRole]), "POST /api/upload/admin");
});

test("profile and cover photo uploads check the login before reading the file", () => {
  const profileRoutes = require("./profileRoutes");
  for (const path of ["/update/coverPic", "/update/profilePic"]) {
    const route = findRoute(profileRoutes, "POST", path);
    assert.equal(route.handlers[0], isAuth, `${path} should start with isAuth`);
  }
});

test("the client-claimed coin reward endpoint stays switched off", () => {
  const walletRoutes = require("./walletRoutes");
  assert.equal(
    routesOf(walletRoutes).some((route) => route.path === "/action-reward"),
    false,
  );
});

test("private settings and Ludo cleanup need a login", () => {
  assert.equal(findRoute(require("./settingRoutes"), "GET", "/").handlers[0], isAuth, "GET /api/setting");
  assert.ok(hasAny(findRoute(require("./ludoRoutes"), "POST", "/cleanup"), [isAdminRole]), "POST /api/ludo/cleanup");
});

test("data import stays off without DATA_IMPORT_ENABLED, even with a valid secret", async () => {
  const express = require("express");
  const saved = { ...process.env };
  process.env.NODE_ENV = "production";
  process.env.DATA_IMPORT_SECRET = "s".repeat(32);
  delete process.env.DATA_IMPORT_ENABLED;
  const server = express().use(require("./dataImportRoutes")).listen(0);
  try {
    const url = `http://127.0.0.1:${server.address().port}/status`;
    const res = await fetch(url, { headers: { "x-data-import-secret": "s".repeat(32) } });
    assert.equal(res.status, 404);
    process.env.DATA_IMPORT_ENABLED = "1";
    assert.equal((await fetch(url, { headers: { "x-data-import-secret": "wrong" } })).status, 401);
  } finally {
    server.close();
    process.env = saved;
  }
});
