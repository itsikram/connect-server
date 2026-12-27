// Requests to addresses that come from outside: a link somebody typed, or one
// in another service's answer. They must never reach this machine or its own
// network, so the address is checked when the connection is made: after the
// name look-up, and again for every redirect.
const dns = require("dns");
const http = require("http");
const https = require("https");
const net = require("net");
const axios = require("axios");

const internal = new net.BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "::/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2002::/16",
  "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
]) {
  const [address, prefix] = range.split("/");
  internal.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
}

/** True for loopback, private, link-local and reserved addresses, and for anything that is no address. */
const isInternalAddress = (value) => {
  const address = String(value).replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d+\.)/i, "");
  const family = net.isIP(address);
  if (!family) return true;
  if (family === 6 && /^::ffff:/i.test(address)) return true; // an IPv4 address in disguise
  return internal.check(address, family === 6 ? "ipv6" : "ipv4");
};

const refused = () => Object.assign(new Error("This address cannot be used"), { code: "internal_address", status: 400 });

// Used by the connection itself, so a name that answers differently the second
// time gains nothing.
const publicLookup = (hostname, options, callback) =>
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const usable = addresses.filter((entry) => !isInternalAddress(entry.address));
    if (!usable.length) return callback(refused());
    return options.all ? callback(null, usable) : callback(null, usable[0].address, usable[0].family);
  });

// An address written as numbers is not looked up, so it is checked here.
const checkHost = (hostname) => {
  const host = String(hostname || "").replace(/^\[|\]$/g, "");
  if (!host || (net.isIP(host) && isInternalAddress(host))) throw refused();
};

/** The URL, or an error with `status: 400` when it is no plain web address or an internal one. */
const assertPublicUrl = (value, { httpsOnly = false } = {}) => {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw Object.assign(new Error("Enter a valid web address"), { code: "bad_address", status: 400 });
  }
  const allowed = httpsOnly ? ["https:"] : ["https:", "http:"];
  if (!allowed.includes(url.protocol) || url.username || url.password) {
    throw Object.assign(new Error(httpsOnly ? "The address must start with https://" : "The address must start with http:// or https://"), { code: "bad_address", status: 400 });
  }
  checkHost(url.hostname);
  return url;
};

/** Options for axios that keep a request and its redirects on the public internet. */
const PUBLIC_ONLY = {
  httpAgent: new http.Agent({ lookup: publicLookup }),
  httpsAgent: new https.Agent({ lookup: publicLookup }),
  proxy: false,
  maxRedirects: 5,
  beforeRedirect: (options) => checkHost(options.hostname),
};

/**
 * axios.get for such an address. Pass `httpsOnly` to refuse plain http, and
 * always a `timeout` and a size limit (`maxContentLength`, or count the stream).
 */
const publicGet = async (value, { httpsOnly = false, ...options } = {}) =>
  axios.get(assertPublicUrl(value, { httpsOnly }).href, { ...options, ...PUBLIC_ONLY, maxRedirects: options.maxRedirects ?? PUBLIC_ONLY.maxRedirects });

module.exports = { publicGet, assertPublicUrl, isInternalAddress, PUBLIC_ONLY };
