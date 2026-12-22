/**
 * Apple call pushes ("VoIP" pushes) for the iPhone app.
 *
 * An ordinary push only shows a notification. A call push makes iOS start the
 * app, even after the user closed it, and the app shows the iPhone's own
 * ringing call screen (app: modules/connect-ios-background/ios/ConnectVoipPush.swift).
 * They are sent straight to Apple (HTTP/2), not through Expo or Firebase.
 *
 * Needs a key from a paid Apple Developer account, in the environment:
 *   APNS_KEY_ID      the key's id (10 characters)
 *   APNS_TEAM_ID     the developer team's id (10 characters)
 *   APNS_KEY         the .p8 file's text ("\n" may be written for line ends),
 *                    or APNS_KEY_BASE64 (the file, base64), or APNS_KEY_PATH
 *   APNS_BUNDLE_ID   optional, the app's id (default com.connect.app)
 * Without them nothing here sends: iPhones then get the ordinary notification
 * only, as before.
 *
 * The app registers its address for these pushes in the same list as the
 * ordinary push addresses (Profile.deviceTokens), marked with a prefix:
 *   apnsvoip:<address in hex>;<the same phone's ordinary push address>
 * Everything else that sends pushes must leave such entries out
 * (splitDeviceTokens); they are not Firebase or Expo tokens.
 */
const fs = require('fs');
const http2 = require('http2');
const jwt = require('jsonwebtoken');

const VOIP_TOKEN_PREFIX = 'apnsvoip:';
const PRODUCTION_HOST = 'https://api.push.apple.com';
const SANDBOX_HOST = 'https://api.sandbox.push.apple.com';
// Apple accepts a sign-in token for an hour and refuses new ones made more
// often than every 20 minutes.
const PROVIDER_TOKEN_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;
const DEFAULT_RING_SECONDS = 60;

const redact = (token) => {
  const text = String(token || '');
  return text.length <= 12 ? '***' : `${text.slice(0, 6)}…${text.slice(-4)}`;
};

/** { raw, token, paired } for an "apnsvoip:" entry, else null. */
function parseVoipDeviceToken(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw.startsWith(VOIP_TOKEN_PREFIX)) return null;
  const rest = raw.slice(VOIP_TOKEN_PREFIX.length);
  const cut = rest.indexOf(';');
  const token = (cut === -1 ? rest : rest.slice(0, cut)).trim().toLowerCase();
  const paired = cut === -1 ? '' : rest.slice(cut + 1).trim();
  return { raw, token: /^[0-9a-f]{32,400}$/.test(token) ? token : '', paired };
}

const isVoipDeviceToken = (value) => String(value == null ? '' : value).trim().startsWith(VOIP_TOKEN_PREFIX);

/**
 * A profile's push addresses, apart: `ordinary` for Expo / Firebase, `voip`
 * for Apple call pushes (parsed, see parseVoipDeviceToken).
 */
function splitDeviceTokens(list) {
  const ordinary = [];
  const voip = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const parsed = parseVoipDeviceToken(entry);
    if (parsed) voip.push(parsed);
    else ordinary.push(entry);
  }
  return { ordinary, voip };
}

/** A list of push addresses without the Apple call push entries. */
const ordinaryDeviceTokens = (list) => (Array.isArray(list) ? list : []).filter((entry) => !isVoipDeviceToken(entry));

function readConfig(env = process.env) {
  const keyId = String(env.APNS_KEY_ID || '').trim();
  const teamId = String(env.APNS_TEAM_ID || '').trim();
  let key = String(env.APNS_KEY || '').trim();
  if (!key && env.APNS_KEY_BASE64) {
    try {
      key = Buffer.from(String(env.APNS_KEY_BASE64).trim(), 'base64').toString('utf8').trim();
    } catch (_) {
      key = '';
    }
  }
  if (!key && env.APNS_KEY_PATH) {
    try {
      key = fs.readFileSync(String(env.APNS_KEY_PATH).trim(), 'utf8').trim();
    } catch (_) {
      key = '';
    }
  }
  if (!keyId || !teamId || !key) return null;
  return {
    keyId,
    teamId,
    key: key.replace(/\\n/g, '\n'),
    bundleId: String(env.APNS_BUNDLE_ID || 'com.connect.app').trim(),
    // Tests point these at a stand-in for Apple.
    hosts: [
      String(env.APNS_HOST || PRODUCTION_HOST).trim(),
      String(env.APNS_SANDBOX_HOST || SANDBOX_HOST).trim(),
    ],
  };
}

const isConfigured = () => readConfig() !== null;

let providerToken = null; // { value, madeAt, keyId, teamId }

function getProviderToken(config, now = Date.now()) {
  if (
    providerToken &&
    providerToken.keyId === config.keyId &&
    providerToken.teamId === config.teamId &&
    now - providerToken.madeAt < PROVIDER_TOKEN_MS
  ) {
    return providerToken.value;
  }
  const value = jwt.sign({ iss: config.teamId, iat: Math.floor(now / 1000) }, config.key, {
    algorithm: 'ES256',
    header: { alg: 'ES256', kid: config.keyId },
  });
  providerToken = { value, madeAt: now, keyId: config.keyId, teamId: config.teamId };
  return value;
}

// One connection to each of Apple's hosts, reused: Apple asks for that.
const sessions = new Map();

function getSession(host) {
  const open = sessions.get(host);
  if (open && !open.closed && !open.destroyed) return open;
  const session = http2.connect(host);
  const drop = () => {
    if (sessions.get(host) === session) sessions.delete(host);
  };
  session.on('error', drop);
  session.on('close', drop);
  session.on('goaway', drop);
  // An idle connection must not keep the process (or a test) alive.
  session.unref();
  sessions.set(host, session);
  return session;
}

function closeSessions() {
  for (const session of sessions.values()) {
    try {
      session.close();
    } catch (_) {}
  }
  sessions.clear();
  providerToken = null;
}

function post(host, deviceToken, headers, body) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      fn(value);
    };
    let request;
    try {
      request = getSession(host).request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        'content-type': 'application/json',
        ...headers,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let status = 0;
    let text = '';
    request.setEncoding('utf8');
    request.on('response', (responseHeaders) => {
      status = Number(responseHeaders[':status']) || 0;
    });
    request.on('data', (chunk) => {
      text += chunk;
    });
    request.on('end', () => {
      let reason = '';
      try {
        reason = text ? String(JSON.parse(text).reason || '') : '';
      } catch (_) {}
      finish(resolve, { status, reason });
    });
    request.on('error', (error) => finish(reject, error));
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      try {
        request.close(http2.constants.NGHTTP2_CANCEL);
      } catch (_) {}
      finish(reject, new Error('Apple did not answer in time'));
    });
    request.end(body);
  });
}

// Which of Apple's two hosts took a phone's address last time. A build
// installed from Xcode has an address for the test host, one from TestFlight
// or the App Store for the real one; the address does not say which.
const hostByToken = new Map();
const rememberHost = (token, host) => {
  if (hostByToken.size > 5000) hostByToken.clear();
  hostByToken.set(token, host);
};

async function sendOne(config, entry, body, ringSeconds) {
  const headersFor = () => ({
    authorization: `bearer ${getProviderToken(config)}`,
    'apns-topic': `${config.bundleId}.voip`,
    'apns-push-type': 'voip',
    'apns-priority': '10',
    // A call that rang out must not ring later: Apple drops the push then.
    'apns-expiration': String(Math.floor(Date.now() / 1000) + ringSeconds),
  });
  const known = hostByToken.get(entry.token);
  const hosts = known ? [known, ...config.hosts.filter((host) => host !== known)] : config.hosts;

  let last = { status: 0, reason: '' };
  for (const host of hosts) {
    let answer = await post(host, entry.token, headersFor(), body);
    if (answer.status === 403 && answer.reason === 'ExpiredProviderToken') {
      providerToken = null;
      answer = await post(host, entry.token, headersFor(), body);
    }
    last = answer;
    if (answer.status === 200) {
      rememberHost(entry.token, host);
      return { ok: true };
    }
    // The address belongs to the other host: try that one.
    if (answer.status === 400 && answer.reason === 'BadDeviceToken') continue;
    break;
  }
  const gone =
    last.status === 410 ||
    (last.status === 400 && (last.reason === 'BadDeviceToken' || last.reason === 'DeviceTokenNotForTopic'));
  return { ok: false, gone, status: last.status, reason: last.reason };
}

/**
 * Rings the iPhones behind `entries` (from splitDeviceTokens) for a call.
 * `data` is the incoming call's push data (type, channelName, callerId, …).
 *
 * Resolves with { sent, failed, invalid }: the entries that Apple took, the
 * ones it did not (their phones need the ordinary notification instead), and
 * the raw list entries that are no longer valid and should be removed.
 * Never rejects.
 */
async function sendCallPush(entries, data = {}, { ringSeconds = DEFAULT_RING_SECONDS } = {}) {
  const result = { sent: [], failed: [], invalid: [] };
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return result;
  const config = readConfig();
  if (!config) {
    result.failed.push(...list);
    return result;
  }

  // One push for each phone, even if it is in the list twice.
  const byToken = new Map();
  for (const entry of list) {
    if (!entry || !entry.token) {
      if (entry) {
        result.failed.push(entry);
        result.invalid.push(entry.raw);
      }
      continue;
    }
    if (!byToken.has(entry.token)) byToken.set(entry.token, []);
    byToken.get(entry.token).push(entry);
  }

  const seconds = Math.max(5, Math.round(Number(ringSeconds) || DEFAULT_RING_SECONDS));
  const payload = { aps: {}, ringSeconds: String(seconds) };
  for (const [key, value] of Object.entries(data || {})) {
    if (key === 'aps' || value == null) continue;
    payload[key] = typeof value === 'string' ? value : String(value);
  }
  const body = JSON.stringify(payload);

  await Promise.all(
    [...byToken.values()].map(async (same) => {
      let outcome;
      try {
        outcome = await sendOne(config, same[0], body, seconds);
      } catch (error) {
        outcome = { ok: false, gone: false, status: 0, reason: error?.message || String(error) };
      }
      if (outcome.ok) {
        result.sent.push(...same);
        return;
      }
      result.failed.push(...same);
      if (outcome.gone) result.invalid.push(...same.map((entry) => entry.raw));
      console.warn('[apns] call push not delivered', {
        token: redact(same[0].token),
        status: outcome.status,
        reason: outcome.reason,
      });
    }),
  );
  return result;
}

module.exports = {
  VOIP_TOKEN_PREFIX,
  parseVoipDeviceToken,
  isVoipDeviceToken,
  splitDeviceTokens,
  ordinaryDeviceTokens,
  isConfigured,
  sendCallPush,
  closeSessions,
};
