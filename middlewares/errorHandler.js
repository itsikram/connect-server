// Last middlewares of the app: JSON instead of Express's HTML pages, and no
// stack traces or database messages in responses, whatever NODE_ENV says.
const apiNotFound = (req, res) => res.status(404).json({ message: "Not found" });

// Many handlers answer a failure with `error.message`. That is fine for texts
// written for people, but the same line also passes on what the database, the
// network or a bug says: queries, table names, host names and file paths.
const INTERNAL_CODE = /\bE[A-Z]{4,}\b/; // ECONNREFUSED, ENOENT, ...
const INTERNAL_TEXT = new RegExp(
  [
    "prisma", "invocation", "\\bSQL\\b", "fetch failed", "socket hang up", "getaddrinfo",
    "is not (a function|defined|iterable)", "Cannot (read|set|destructure)", "Unexpected (token|end)", "Invalid (time value|URL)",
    "node_modules", "\\.js:\\d+", "[A-Za-z]:\\\\", "/home/", "https?://", "\\bat .+:\\d+:\\d+", "`",
  ].join("|"),
  "i",
);
const GENERIC = "Something went wrong. Please try again later.";
const ERROR_FIELDS = ["message", "error", "details", "detail", "reason", "cause"];

const isInternal = (text) => INTERNAL_CODE.test(text) || INTERNAL_TEXT.test(text);

/** The body without internal error texts and stack traces. */
const withoutInternals = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const clean = { ...body };
  delete clean.stack;
  for (const field of ERROR_FIELDS) {
    const value = clean[field];
    if (typeof value === "string" && isInternal(value.slice(0, 2000))) clean[field] = GENERIC;
    else if (value && typeof value === "object") clean[field] = withoutInternals(value instanceof Error ? { message: value.message } : value);
  }
  return clean;
};

/** Every failed (5xx) JSON answer goes through withoutInternals; admins still see the details. */
const hideInternals = (req, res, next) => {
  const json = res.json;
  res.json = function hideInternalsJson(body) {
    return json.call(this, res.statusCode >= 500 && !req.admin ? withoutInternals(body) : body);
  };
  next();
};

// eslint-disable-next-line no-unused-vars -- Express needs all four arguments
const errorHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);

  let status = Number(error?.status || error?.statusCode) || 500;
  if (error?.name === "MulterError") status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
  if (status < 400 || status > 599) status = 500;

  if (status >= 500) {
    // Path only: query strings can hold tokens.
    console.error(`[error] ${req.method} ${req.path}`, error);
    return res.status(status).json({ message: "Something went wrong. Please try again later." });
  }
  const messages = { 400: "Invalid request", 413: "The file or request is too large" };
  return res.status(status).json({ message: messages[status] || "Request failed" });
};

module.exports = { apiNotFound, errorHandler, hideInternals };
