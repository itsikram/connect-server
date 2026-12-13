// Last middlewares of the app: JSON instead of Express's HTML pages, and no
// stack traces or database messages in responses, whatever NODE_ENV says.
const apiNotFound = (req, res) => res.status(404).json({ message: "Not found" });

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

module.exports = { apiNotFound, errorHandler };
