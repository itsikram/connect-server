// MySQL connection settings come from DB_HOST, DB_PORT, DB_NAME, DB_USER and
// DB_PASSWORD. Prisma (client and CLI) reads a single DATABASE_URL, so this
// builds it from those variables. When DB_HOST / DB_NAME are not set, an
// existing DATABASE_URL is used as-is.

function buildDatabaseUrl(env = process.env) {
  const host = String(env.DB_HOST || "").trim();
  const name = String(env.DB_NAME || "").trim();
  if (!host || !name) return null;
  const port = String(env.DB_PORT || "").trim() || "3306";
  const user = encodeURIComponent(String(env.DB_USER || "").trim());
  const password = encodeURIComponent(String(env.DB_PASSWORD ?? ""));
  const auth = user ? `${user}${password ? `:${password}` : ""}@` : "";
  return `mysql://${auth}${host}:${port}/${encodeURIComponent(name)}`;
}

// Optional Prisma pool settings: DB_CONNECTION_LIMIT (connections this
// process may open; Prisma's default is 2 x CPU cores + 1) and DB_POOL_TIMEOUT
// (seconds a query waits for a free connection; default 10). Unset = Prisma's
// defaults. A value already in DATABASE_URL wins.
function withPoolSettings(url, env = process.env) {
  if (!url) return url;
  const params = [
    ["connection_limit", env.DB_CONNECTION_LIMIT],
    ["pool_timeout", env.DB_POOL_TIMEOUT],
  ].filter(([name, value]) => /^\d+$/.test(String(value ?? "").trim()) && !new RegExp(`[?&]${name}=`).test(url));
  if (!params.length) return url;
  const query = params.map(([name, value]) => `${name}=${String(value).trim()}`).join("&");
  return `${url}${url.includes("?") ? "&" : "?"}${query}`;
}

/** Sets process.env.DATABASE_URL from the DB_* variables; returns the URL in use. */
function applyDatabaseUrl(env = process.env) {
  const url = withPoolSettings(buildDatabaseUrl(env) || env.DATABASE_URL, env);
  if (url) env.DATABASE_URL = url;
  return env.DATABASE_URL || null;
}

module.exports = { buildDatabaseUrl, applyDatabaseUrl, withPoolSettings };
