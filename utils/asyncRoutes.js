// Express 4 does not notice when an async handler fails: the request would
// stay without an answer. Loaded once in index.js, before any router, this
// hands such errors to the error handler like all others.
const Layer = require("express/lib/router/layer");

Layer.prototype.handle_request = function handleRequest(req, res, next) {
  const handler = this.handle;
  if (handler.length > 3) return next(); // an error handler
  const failed = (error) => {
    if (!res.headersSent) return next(error || new Error("The request failed"));
    console.error("[server] error after the answer:", error?.message || error);
  };
  try {
    const running = handler(req, res, next);
    if (running instanceof Promise) running.catch(failed);
  } catch (error) {
    next(error);
  }
};
