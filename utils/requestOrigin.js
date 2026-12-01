// The public origin (https://host) a request reached this server at.
//
// X-Forwarded-Host is only trusted when this process sits behind an internal
// proxy or tunnel (Host is localhost, an IP, or a dotless name like
// "internal:4000"), and then only its last value: the hop next to us appends
// its own host after whatever the client sent. When the request arrives with a
// public Host (Apache/Passenger route on it), that Host is used as is, so a
// client-sent X-Forwarded-Host cannot change links built from it.

const HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$/i;
const LOCAL_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const IP_RE = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/;

const headerOf = (req, name) => {
  if (typeof req?.get === "function") return req.get(name);
  return req?.headers?.[name.toLowerCase()];
};

const isInternalHost = (host) =>
  !host || LOCAL_RE.test(host) || IP_RE.test(host) || !host.split(":")[0].includes(".");

const requestHost = (req) => {
  const direct = String(headerOf(req, "host") || "").trim().toLowerCase();
  if (!isInternalHost(direct)) return HOST_RE.test(direct) ? direct : "";
  const forwarded = String(headerOf(req, "x-forwarded-host") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const host = forwarded.length ? forwarded[forwarded.length - 1] : direct;
  return HOST_RE.test(host) ? host : "";
};

/** "https://host" for a public host, "<proto>://localhost:port" for a local one, or "". */
const requestOrigin = (req) => {
  const host = requestHost(req);
  if (!host) return "";
  if (!LOCAL_RE.test(host)) return `https://${host}`;
  const proto = String(headerOf(req, "x-forwarded-proto") || req?.protocol || "http")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return `${proto === "https" ? "https" : "http"}://${host}`;
};

module.exports = { requestOrigin, requestHost };
