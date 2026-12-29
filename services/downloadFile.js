// Saves a file another service offers (Cobalt, the ytv-dl server, Facebook's
// CDN, our own storage) with an end to its size and time.
const fs = require("fs");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const axios = require("axios");
const { publicGet, PUBLIC_ONLY } = require("../utils/publicFetch");

const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_DOWNLOAD_MS = 30 * 60 * 1000;

/** An error whose text is meant for the person; any other stays in the log. */
const tell = (message) => Object.assign(new Error(message), { forPerson: true });

/**
 * axios stream of an address that the service at `service` named. That service
 * may stand in our own network, so files on its host are taken as they are;
 * every other address has to be a public one.
 */
const openOffered = (address, service, options = {}) => {
  const settings = { timeout: 60000, validateStatus: () => true, ...options, responseType: "stream" };
  const url = new URL(address);
  return /^https?:$/.test(url.protocol) && url.hostname === new URL(service).hostname
    ? axios.get(url.href, { ...settings, maxRedirects: 5, beforeRedirect: PUBLIC_ONLY.beforeRedirect })
    : publicGet(address, settings);
};

/** The first characters of an answer that is no file, for the log. */
const readStart = async (stream) => {
  let text = "";
  for await (const chunk of stream) {
    text += chunk.toString("utf8");
    if (text.length >= 300) break; // leaving the loop closes the stream
  }
  return text.slice(0, 300);
};

/** Resolves with the size in bytes. */
const saveStream = async (stream, destPath, { maxBytes = MAX_DOWNLOAD_BYTES, maxMs = MAX_DOWNLOAD_MS, onBytes } = {}) => {
  let size = 0;
  const count = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) return done(tell("This video is too large to save here."));
      onBytes?.(size);
      return done(null, chunk);
    },
  });
  await pipeline(stream, count, fs.createWriteStream(destPath), { signal: AbortSignal.timeout(maxMs) });
  return size;
};

module.exports = { MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_MS, tell, openOffered, readStart, saveStream };
