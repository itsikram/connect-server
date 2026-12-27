// Shared Prisma client for the MySQL database (DB_HOST, DB_PORT, DB_NAME,
// DB_USER, DB_PASSWORD — or a full DATABASE_URL; see config/databaseUrl.js).
// Require this module instead of creating new PrismaClient instances so the
// whole process shares one connection pool.
//
// The client is extended so rows keep their Mongo shape:
// - every row that has an `id` also gets `_id` equal to it (nested includes
//   too), so API responses and socket payloads that read `_id` keep working.
//   A select may name `_id` like a column: `select: { _id: true }` returns
//   `_id` without `id`, `select: { id: true }` returns both.
// - top-level create / createMany / upsert fill `id` with a new ObjectId-style
//   hex string when none is given. Nested creates should pass `id: newId()`;
//   otherwise the schema's cuid() default applies.
//
// `_id` is set as a plain property after each query. (It used to be a Prisma
// `result` extension field, which wraps every row in a Proxy: serializing a
// response was ~4x slower and every property read ~8x slower, which made the
// single API process CPU-bound under load.)
const { PrismaClient, Prisma } = require("@prisma/client");
const { applyDatabaseUrl } = require("./databaseUrl");

// Before the client is created: it reads DATABASE_URL at construction.
applyDatabaseUrl();
const { newId } = require("../utils/objectId");
const { recordQuery } = require("../utils/requestStats");
const { invalidateModels, clear: clearCache } = require("../utils/cache");

const withId = (data) =>
  data && typeof data === "object" && data.id == null ? { ...data, id: newId() } : data;

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);

// Model name -> Map(relation field -> related model name).
const RELATIONS = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name,
    new Map(model.fields.filter((field) => field.kind === "object").map((field) => [field.name, field.type])),
  ]),
);

// What a query's select / include asked for, per relation level:
//   hideId   the select named `_id` but not `id`: return `_id` only
//   skipId   the select said `_id: false`
const DEFAULT_PLAN = Object.freeze({ hideId: false, skipId: false, relations: null });

function planRelations(selection, plan) {
  for (const [key, value] of Object.entries(selection)) {
    if (key === "_count" || !isPlainObject(value)) continue;
    const nested = prepareSelection(value);
    selection[key] = nested.args;
    if (nested.plan !== DEFAULT_PLAN) (plan.relations ||= {})[key] = nested.plan;
  }
}

/**
 * Removes `_id` from selects (it is not a column) and returns the args to run
 * plus the plan addIds() follows. The caller's args objects are not changed;
 * shared select constants (e.g. `{ id: true, _id: true, ... }`) stay as they are.
 */
function prepareSelection(args) {
  if (!isPlainObject(args) || (!isPlainObject(args.select) && !isPlainObject(args.include))) {
    return { args, plan: DEFAULT_PLAN };
  }
  const plan = { hideId: false, skipId: false, relations: null };
  const next = { ...args };
  if (isPlainObject(args.select)) {
    const select = { ...args.select };
    if ("_id" in select) {
      const wantsId = Boolean(select._id);
      delete select._id;
      if (!wantsId) plan.skipId = true;
      else if (!select.id) {
        select.id = true;
        plan.hideId = true;
      }
    }
    planRelations(select, plan);
    next.select = select;
  }
  if (isPlainObject(args.include)) {
    const include = { ...args.include };
    planRelations(include, plan);
    next.include = include;
  }
  return { args: next, plan };
}

/** Adds `_id` to `value` (a row or rows of `model`) and to its included relations. */
function addIds(value, model, plan) {
  if (Array.isArray(value)) {
    for (const row of value) addIds(row, model, plan);
    return value;
  }
  if (!isPlainObject(value)) return value;
  const relations = RELATIONS.get(model);
  if (relations) {
    for (const key of Object.keys(value)) {
      const related = relations.get(key);
      if (related && value[key] !== null && typeof value[key] === "object") {
        addIds(value[key], related, plan.relations?.[key] || DEFAULT_PLAN);
      }
    }
  }
  if (!plan.skipId && Object.prototype.hasOwnProperty.call(value, "id")) {
    value._id = value.id;
    if (plan.hideId) delete value.id;
  }
  return value;
}

// Operations whose `select` describes rows (not counts / aggregates).
const ROW_OPERATIONS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "create",
  "createManyAndReturn",
  "update",
  "updateManyAndReturn",
  "upsert",
  "delete",
]);

const WRITE_OPERATIONS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

// Presence bookkeeping runs on every request / socket event; it must not
// flush cached feeds and profiles (they tolerate a slightly old "online" flag).
const PRESENCE_FIELDS = new Set(["isActive", "lastActive", "lastLogin", "lastLocation", "updatedAt"]);
const isPresenceOnlyWrite = (model, operation, args) =>
  (model === "Profile" || model === "User") &&
  (operation === "update" || operation === "updateMany") &&
  args?.data &&
  Object.keys(args.data).every((key) => PRESENCE_FIELDS.has(key));

// A person's stored position is private: no Profile read returns lastLocation
// unless it names the column (`select: { lastLocation: true }` or
// `omit: { lastLocation: false }`). That covers full rows and profiles loaded
// as a relation (a post's author, a connect, ...). Who may be sent a position
// is decided in utils/locationPrivacy.js.
//
// The same goes for password hashes and reset links, so that a whole User or
// Admin row in an answer never carries them. Code that checks a password reads
// it with `omit: { password: false }` (WITH_PASSWORD in utils/sessionToken.js).
const LOGIN_SECRETS = { password: true, resetPasswordToken: true, resetPasswordExpire: true };
const DEFAULT_OMIT = { profile: { lastLocation: true }, user: LOGIN_SECRETS, admin: LOGIN_SECRETS };

const base = new PrismaClient({
  log: process.env.NODE_ENV === "production" ? ["error"] : ["warn", "error"],
  omit: DEFAULT_OMIT,
});

// updateMany / deleteMany / createMany that matched no rows changed nothing,
// so cached reads stay valid. (E.g. the "mark delivered" update every socket
// connect runs used to drop every user's cached chat list.)
const changedNothing = (operation, result) =>
  (operation === "updateMany" || operation === "deleteMany" || operation === "createMany") &&
  result?.count === 0;

const prisma = base.$extends({
  client: {
    /**
     * One raw write (Prisma.sql`...`) that touches only the tables of these
     * `models`: unlike after $executeRaw, what is cached of others stays.
     */
    async $executeOnly(models, sql) {
      try {
        return await base.$executeRaw(sql);
      } finally {
        invalidateModels(models);
      }
    },
  },
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        let plan = null;
        if (ROW_OPERATIONS.has(operation)) ({ args, plan } = prepareSelection(args));
        const started = performance.now();
        let result;
        try {
          result = await query(args);
          return plan ? addIds(result, model, plan) : result;
        } finally {
          recordQuery(performance.now() - started);
          // After the write (success or not): drop cached reads of this table.
          if (
            WRITE_OPERATIONS.has(operation) &&
            !isPresenceOnlyWrite(model, operation, args) &&
            !changedNothing(operation, result)
          ) {
            invalidateModels([model]);
          }
        }
      },
      create({ args, query }) {
        args.data = withId(args.data);
        return query(args);
      },
      createMany({ args, query }) {
        args.data = Array.isArray(args.data) ? args.data.map(withId) : withId(args.data);
        return query(args);
      },
      upsert({ args, query }) {
        args.create = withId(args.create);
        return query(args);
      },
    },
    // Raw writes can touch any table: clear the whole cache afterwards.
    async $executeRaw({ args, query }) {
      try {
        return await query(args);
      } finally {
        clearCache();
      }
    },
    async $executeRawUnsafe({ args, query }) {
      try {
        return await query(args);
      } finally {
        clearCache();
      }
    },
  },
});

let mysqlReady = false;

async function connectMySQL() {
  if (!process.env.DATABASE_URL) {
    console.warn("DB_HOST / DB_NAME (or DATABASE_URL) are not set — MySQL (Prisma) is disabled");
    return false;
  }
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
    try {
      await require("../utils/messageEditColumns").ensureMessageColumns(prisma);
    } catch (e) {
      console.error("Could not add the message edit / delivery columns:", e.message || e);
    }
    mysqlReady = true;
    console.log("MySQL connected (Prisma)");
  } catch (e) {
    mysqlReady = false;
    console.error("MySQL connection failed (Prisma):", e.message || e);
  }
  return mysqlReady;
}

const isMySQLReady = () => mysqlReady;

module.exports = { prisma, connectMySQL, isMySQLReady };
