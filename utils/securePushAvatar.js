// Notification picture for secure messages: the sender's profile photo,
// blurred, with a lock on top. It is drawn here, so every client shows it
// (Android, iOS, browsers) without an update: they only download a picture.
//
// Served by Routes/pushAvatarRoutes.js, linked from chat pushes.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const axios = require('axios');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const { getDriveFileStream, parseDriveMediaUrl, resolveMediaBase } = require('./googleDrive');
const { loadServerSettings } = require('./serverSettingsStore');
const { resolvePushImageUrl } = require('./pushImage');

const SIZE = 256;
const BLUR = 7; // sigma at SIZE px: colours and outline stay, the face does not
const BACKDROP = '0x057a97'; // brand cyan, behind transparent photos and when there is no photo
const LOCK_PATH = path.join(__dirname, 'assets', 'secure-lock.png');
const STYLE_VERSION = 1; // raise when the look changes: it is part of the link

const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const RENDER_TIMEOUT_MS = 8000;
const MAX_RENDERS = 3;
const MAX_WAITING = 50;
const MAX_CACHED = 300; // ~6 KB each

// A profile photo link is whatever the user saved, so only known photo hosts
// are fetched; anything else could point this server at a private address.
const PHOTO_HOST_RE = /^(res\.cloudinary\.com|([a-z0-9-]+\.)*googleusercontent\.com)$/i;

const ownOrigins = () =>
  [process.env.CLIENT_URL, process.env.FRONTEND_URL, process.env.PUBLIC_SERVER_URL]
    .map((value) => {
      try {
        return new URL(String(value || '')).origin;
      } catch (_e) {
        return '';
      }
    })
    .filter(Boolean);

const isAllowedPhotoUrl = (value) => {
  try {
    const url = new URL(value);
    if (ownOrigins().includes(url.origin)) return true;
    return url.protocol === 'https:' && !url.port && PHOTO_HOST_RE.test(url.hostname);
  } catch (_e) {
    return false;
  }
};

const readStream = (stream, limit) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => stream.destroy(new Error('photo download timed out')), FETCH_TIMEOUT_MS);
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) return stream.destroy(new Error('photo is too large'));
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    stream.on('close', () => {
      clearTimeout(timer);
      reject(new Error('photo download was cut off'));
    });
  });

/** The photo's bytes, or null when the profile has no photo we can fetch. */
async function fetchPhoto(photo) {
  const media = parseDriveMediaUrl(photo);
  if (media) {
    const upstream = await getDriveFileStream(media.account, media.fileId);
    if (!upstream) return null;
    if (upstream.status >= 400) {
      upstream.data.resume();
      throw new Error(`photo download failed (${upstream.status})`);
    }
    return readStream(upstream.data, MAX_PHOTO_BYTES);
  }
  const url = resolvePushImageUrl(photo);
  if (!url || !isAllowedPhotoUrl(url)) return null;
  const { data } = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: FETCH_TIMEOUT_MS,
    maxContentLength: MAX_PHOTO_BYTES,
    maxRedirects: 0,
  });
  return Buffer.from(data);
}

/** Blurs `photo` (any image format ffmpeg reads; null for none) under the lock. JPEG bytes. */
function drawLockedPhoto(photo) {
  const base = ['-f', 'lavfi', '-i', `color=c=${BACKDROP}:s=${SIZE}x${SIZE}:d=1:r=1`, '-i', LOCK_PATH];
  const args = photo
    ? [
        ...base,
        '-i', 'pipe:0',
        '-filter_complex',
        `[2:v]scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase,crop=${SIZE}:${SIZE}[photo];` +
          `[0:v][photo]overlay=format=rgb,gblur=sigma=${BLUR}[soft];[soft][1:v]overlay=format=rgb`,
      ]
    : [...base, '-filter_complex', '[0:v][1:v]overlay=format=rgb'];

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      ffmpegInstaller.path,
      ['-hide_banner', '-loglevel', 'error', ...args, '-frames:v', '1', '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
      { windowsHide: true },
    );
    const out = [];
    let problem = '';
    const timer = setTimeout(() => ffmpeg.kill('SIGKILL'), RENDER_TIMEOUT_MS);
    ffmpeg.stdout.on('data', (chunk) => out.push(chunk));
    ffmpeg.stderr.on('data', (chunk) => {
      if (problem.length < 500) problem += chunk;
    });
    // ffmpeg stops reading once it has the first frame.
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    ffmpeg.on('close', (code) => {
      clearTimeout(timer);
      const image = Buffer.concat(out);
      if (code === 0 && image.length) return resolve(image);
      return reject(new Error(`ffmpeg ${code}: ${problem.trim().slice(0, 300)}`));
    });
    ffmpeg.stdin.end(photo || undefined);
  });
}

// --- cache, shared by the push (which starts the drawing) and the download ---

const cache = new Map(); // photo link -> Promise<Buffer>
let running = 0;
const waiting = [];

const withRenderSlot = async (work) => {
  if (running >= MAX_RENDERS) {
    if (waiting.length >= MAX_WAITING) throw new Error('too many pictures waiting');
    await new Promise((resolve) => waiting.push(resolve)); // the slot is handed over
  } else {
    running += 1;
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
};

const photoKey = (photo) => String(photo || '').trim();

/** The lock on the brand colour, for a profile without a (readable) photo. Never queued. */
let plain = null;
const plainLock = () => {
  plain = plain || drawLockedPhoto(null);
  plain.catch(() => {
    plain = null;
  });
  return plain;
};

/** Blurred photo with the lock. Rejects when the photo cannot be read. */
function lockedAvatar(photo) {
  const key = photoKey(photo);
  if (!key) return plainLock();
  const known = cache.get(key);
  if (known) {
    cache.delete(key); // most recently used last
    cache.set(key, known);
    return known;
  }
  const pending = withRenderSlot(async () => {
    const bytes = await fetchPhoto(key);
    return bytes ? drawLockedPhoto(bytes) : plainLock();
  });
  cache.set(key, pending);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  // A failure is not remembered: the next request tries again.
  pending.catch((error) => {
    if (cache.get(key) === pending) cache.delete(key);
    console.warn('[secure-push] could not draw the blurred photo:', error?.message || error);
  });
  return pending;
}

async function publicBase() {
  const base = await resolveMediaBase().catch(() => '');
  if (base) return base;
  const { servers } = await loadServerSettings();
  return (servers.find((server) => server.enabled) || servers[0]).url;
}

/**
 * Link to the sender's locked picture, for a push. Also starts drawing it, so
 * it is ready when the phone asks. Never returns the sharp photo.
 */
async function securePushAvatarUrl(profileId, photo) {
  lockedAvatar(photo).catch(() => {});
  const version = crypto.createHash('sha256').update(`${STYLE_VERSION}:${photoKey(photo)}`).digest('hex').slice(0, 12);
  return `${await publicBase()}/api/push-avatar/secure/${encodeURIComponent(String(profileId))}.jpg?v=${version}`;
}

module.exports = { securePushAvatarUrl, lockedAvatar, plainLock, isAllowedPhotoUrl };
