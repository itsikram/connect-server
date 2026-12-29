/**
 * Web Push (VAPID) for iOS Home Screen / PWA background notifications.
 * Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT in server env.
 */
const webpush = require('web-push');
const { prisma, jsonArray, editProfileJsonArray } = require('./db');
const { resolvePushImageUrl, lookupSenderImage } = require('./pushImage');
const { isProfileFocused } = require('../sockets/presence');

const VAPID_PUBLIC = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT =
  (process.env.VAPID_SUBJECT || 'mailto:support@connect.app').trim();

// Browsers get their push address from one of these services: Chrome, Edge on
// Android, Samsung Internet and Opera from Google (some versions: jmt17),
// Firefox from Mozilla, Safari from Apple, Edge on Windows from Microsoft. The
// address reaches us from the client, so any other one is not used: the server
// would send a request to wherever a user tells it to.
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'jmt17.google.com']);
const PUSH_DOMAINS = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];
// Normal use: one or two browsers per person.
const MAX_SUBSCRIPTIONS = 10;
const SEND_TIMEOUT_MS = 10 * 1000;

function isPushAddress(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2000) return false;
  try {
    const { protocol, hostname, port, username, password } = new URL(endpoint);
    if (protocol !== 'https:' || port || username || password) return false;
    return PUSH_HOSTS.has(hostname) || PUSH_DOMAINS.some((domain) => hostname.endsWith(domain));
  } catch {
    return false;
  }
}

let configured = false;

function ensureConfigured() {
  if (configured) return true;
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.warn(
      '[web-push] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY missing — iOS background web notifications disabled'
    );
    return false;
  }
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  configured = true;
  return true;
}

function getVapidPublicKey() {
  return VAPID_PUBLIC || null;
}

function isWebPushReady() {
  return !!(VAPID_PUBLIC && VAPID_PRIVATE);
}

/**
 * Send a web push to all subscriptions on a profile. Removes expired (410/404) subs.
 * @param {string} profileId
 * @param {{ title?: string, body?: string, icon?: string, link?: string, tag?: string, data?: object }} payload
 */
async function sendWebPushToProfile(profileId, payload = {}) {
  if (!ensureConfigured() || !profileId) {
    return { successCount: 0, failureCount: 0, skipped: true };
  }
  // The user is in the app right now; calls still ring (and stop ringing, with
  // missed_call, on their other devices), `force` always sends.
  const type = payload.type || payload.data?.type;
  if (payload.force !== true && !['incoming_call', 'missed_call'].includes(type) && isProfileFocused(profileId)) {
    return { successCount: 0, failureCount: 0, skipped: 'focused' };
  }

  const profile = await prisma.profile.findUnique({
    where: { id: String(profileId) },
    select: { webPushSubscriptions: true },
  });
  const subs = jsonArray(profile?.webPushSubscriptions)
    .filter((sub) => isPushAddress(sub?.endpoint))
    .slice(-MAX_SUBSCRIPTIONS);
  if (!subs.length) {
    return { successCount: 0, failureCount: 0 };
  }

  const title = payload.title || 'Connect';
  const body = payload.body || payload.text || 'You have a new notification';
  const link = payload.link || '/';
  // Person-related alerts show that person's avatar instead of the app logo.
  const icon =
    resolvePushImageUrl(payload.icon) ||
    (await lookupSenderImage(payload.data)) ||
    payload.icon ||
    '/apple-touch-icon.png';
  const tag = payload.tag || payload.type || 'connect';

  const notificationPayload = JSON.stringify({
    title,
    body,
    icon,
    badge: '/apple-touch-icon.png',
    tag,
    requireInteraction: !!payload.requireInteraction,
    silent: payload.silent === true,
    // Custom sound where supported (Android Chrome); iOS uses system sound
    sound: payload.sound || undefined,
    vibrate: payload.vibrate || undefined,
    actions: Array.isArray(payload.actions) ? payload.actions : [],
    data: {
      ...(payload.data || {}),
      // Whose notification this is: a browser can be signed in to several accounts.
      accountId: String(profileId),
      url: link,
      link,
      type: payload.type || 'general',
    },
  });

  let successCount = 0;
  let failureCount = 0;
  const staleEndpoints = [];

  await Promise.all(
    subs.map(async (sub) => {
      const subscription = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys?.p256dh,
          auth: sub.keys?.auth,
        },
      };
      if (!subscription.endpoint || !subscription.keys.p256dh || !subscription.keys.auth) {
        failureCount += 1;
        return;
      }
      try {
        await webpush.sendNotification(subscription, notificationPayload, {
          // Calls should expire quickly; default 24h for other alerts
          TTL: typeof payload.ttl === 'number' ? payload.ttl : 60 * 60 * 24,
          urgency: payload.urgency || 'high',
          timeout: SEND_TIMEOUT_MS,
        });
        successCount += 1;
      } catch (err) {
        failureCount += 1;
        const status = err?.statusCode || err?.status;
        if (status === 404 || status === 410) {
          staleEndpoints.push(sub.endpoint);
        } else {
          console.warn('[web-push] send failed:', status || err?.message || err);
        }
      }
    })
  );

  if (staleEndpoints.length) {
    await editProfileJsonArray(profileId, 'webPushSubscriptions', (list) =>
      list.filter((sub) => !staleEndpoints.includes(sub?.endpoint))
    );
  }

  return { successCount, failureCount };
}

module.exports = {
  MAX_SUBSCRIPTIONS,
  isPushAddress,
  getVapidPublicKey,
  isWebPushReady,
  sendWebPushToProfile,
  ensureConfigured,
};
