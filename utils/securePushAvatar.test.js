// node --test utils/securePushAvatar.test.js
// Draws with the real ffmpeg: the picture is the feature.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');
const express = require('express');
const ffmpeg = require('@ffmpeg-installer/ffmpeg').path;

const ID = 'a'.repeat(24);
const PHOTO = 'https://api.test/api/media/acc1/file1234567890/me.png';
const profiles = new Map();
const pushes = { mobile: [], web: [], saved: [] };
const drive = { photo: null, status: 200, downloads: 0, wait: null };

// Left half red, right half blue: easy to tell sharp, blurred and covered apart.
const photoBytes = execFileSync(ffmpeg, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=400x300:d=1:r=1', '-f', 'lavfi', '-i', 'color=c=blue:s=200x300:d=1:r=1',
  '-filter_complex', '[0:v][1:v]overlay=x=200', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
]);

const stub = (file, exports) => {
  const id = require.resolve(path.join(__dirname, file));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('./db', {
  prisma: { profile: { findUnique: async ({ where }) => profiles.get(where.id) || null } },
  jsonArray: (value) => value || [],
  isValidId: () => true,
});
stub('./googleDrive', {
  parseDriveMediaUrl: (url) => (/\/api\/media\//.test(url) ? { account: 'acc1', fileId: 'file1234567890' } : null),
  getDriveFileStream: async () => {
    drive.downloads += 1;
    if (drive.wait) await drive.wait;
    return { status: drive.status, data: Readable.from([drive.photo]) };
  },
  resolveMediaBase: async () => 'https://api.test',
});
stub('./serverSettingsStore', { loadServerSettings: async () => ({ servers: [{ url: 'https://fallback.test', enabled: true }] }) });
stub('./pushNotifications', { sendChatMessageDataPush: async (to, payload) => void pushes.mobile.push(payload) });
stub('./notificationPrefs', { wantsPushForType: async () => true });
stub('./connectSounds', {
  getConnectSoundPrefs: async () => ({ notificationSound: 'default' }),
  getMessageAlertConfig: () => ({ webSrc: '', silent: false }),
});
stub('./secureMessages', { isSecureMessage: (message) => message?.messageType === 'secure' });
stub('../controllers/notificationController', { saveNotification: async (io, data) => void pushes.saved.push(data) });

const { lockedAvatar, plainLock, isAllowedPhotoUrl, securePushAvatarUrl } = require('./securePushAvatar');
const { notifyNewChatMessage } = require('./chatNotifications');

/** RGB of one pixel of a JPEG. */
const pixelsOf = (jpeg) => {
  const raw = execFileSync(ffmpeg, ['-loglevel', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { input: jpeg });
  assert.equal(raw.length, 256 * 256 * 3, 'a 256 px square');
  return (x, y) => [...raw.subarray((y * 256 + x) * 3, (y * 256 + x) * 3 + 3)];
};

const withServer = async (work) => {
  const app = express();
  app.use('/api/push-avatar', require('../Routes/pushAvatarRoutes'));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await work(`http://127.0.0.1:${server.address().port}/api/push-avatar/secure`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
};

test('the photo is blurred and has a white lock on top', async () => {
  drive.photo = photoBytes;
  const at = pixelsOf(await lockedAvatar(PHOTO));
  const [leftR, , leftB] = at(20, 20);
  const [rightR, , rightB] = at(236, 20);
  assert.ok(leftR > leftB + 80, 'left of the photo is still red');
  assert.ok(rightB > rightR + 80, 'right of the photo is still blue');
  const [edgeR, , edgeB] = at(128, 20);
  assert.ok(edgeR > 40 && edgeB > 40, `the hard edge is smeared, got ${edgeR}/${edgeB}`);
  assert.ok(at(100, 170).every((value) => value > 235), 'the lock is white');
});

test('one photo is downloaded and drawn once', async () => {
  const before = drive.downloads;
  await Promise.all([lockedAvatar(PHOTO), lockedAvatar(PHOTO), securePushAvatarUrl(ID, PHOTO)]);
  assert.equal(drive.downloads, before);
});

test('no photo: the lock on the brand colour', async () => {
  for (const photo of ['', null, '/assets/images/default-profile-pic.png']) {
    const at = pixelsOf(await lockedAvatar(photo));
    const [r, , b] = at(20, 20);
    assert.ok(b > r + 60);
    assert.ok(at(100, 170).every((value) => value > 235));
  }
});

test('only known photo hosts are fetched', () => {
  process.env.CLIENT_URL = 'https://connect.test';
  for (const ok of ['https://res.cloudinary.com/x/image/upload/v1/a.jpg', 'https://lh3.googleusercontent.com/a/b=s96-c', 'https://connect.test/a.png']) {
    assert.equal(isAllowedPhotoUrl(ok), true, ok);
  }
  for (const bad of [
    'http://169.254.169.254/latest/meta-data', 'http://localhost:4000/x', 'https://evil.test/a.jpg', 'http://res.cloudinary.com/a.jpg',
    'https://res.cloudinary.com.evil.test/a.jpg', 'https://evilgoogleusercontent.com/a', 'https://res.cloudinary.com:8443/a', 'file:///etc/passwd', '',
  ]) {
    assert.equal(isAllowedPhotoUrl(bad), false, bad);
  }
});

test('the link changes with the photo', async () => {
  const link = await securePushAvatarUrl(ID, PHOTO);
  assert.match(link, new RegExp(`^https://api\\.test/api/push-avatar/secure/${ID}\\.jpg\\?v=[0-9a-f]{12}$`));
  assert.notEqual(link, await securePushAvatarUrl(ID, ''));
});

test('the route serves the picture', async () => {
  profiles.set(ID, { profilePic: PHOTO });
  await withServer(async (base) => {
    const versioned = await fetch(`${base}/${ID}.jpg?v=abc`);
    assert.equal(versioned.status, 200);
    assert.equal(versioned.headers.get('content-type'), 'image/jpeg');
    assert.match(versioned.headers.get('cache-control'), /immutable/);
    assert.deepEqual(Buffer.from(await versioned.arrayBuffer()), await lockedAvatar(PHOTO));
    assert.match((await fetch(`${base}/${ID}.jpg`)).headers.get('cache-control'), /max-age=3600/);
    assert.equal((await fetch(`${base}/${'b'.repeat(24)}.jpg`)).status, 404);
    assert.equal((await fetch(`${base}/..%2F..%2Fetc.jpg`)).status, 404);
  });
});

test('a photo that cannot be read, or is too slow, gives the lock and is tried again', async () => {
  const other = 'c'.repeat(24);
  await withServer(async (base) => {
    const get = async () => {
      const response = await fetch(`${base}/${other}.jpg?v=1`);
      return { cache: response.headers.get('cache-control'), image: Buffer.from(await response.arrayBuffer()) };
    };
    profiles.set(other, { profilePic: `${PHOTO}?broken` });
    drive.photo = Buffer.from('this is not an image');
    let answer = await get();
    assert.equal(answer.cache, 'no-store');
    assert.deepEqual(answer.image, await plainLock());

    drive.photo = photoBytes;
    answer = await get();
    assert.match(answer.cache, /immutable/);
    assert.notDeepEqual(answer.image, await plainLock());

    let release;
    drive.wait = new Promise((resolve) => { release = resolve; });
    profiles.set(other, { profilePic: `${PHOTO}?slow` });
    const started = Date.now();
    answer = await get();
    assert.equal(answer.cache, 'no-store');
    assert.ok(Date.now() - started < 5000, 'answered before the phone gives up');
    release();
    drive.wait = null;
    assert.match((await get()).cache, /immutable/);
  });
});

test('a secure message pushes the locked picture, other messages the photo', async () => {
  const send = (id, messageType) => notifyNewChatMessage(null, {
    updatedMessage: { _id: id, messageType, message: 'hi' },
    senderId: ID, receiverId: 'd'.repeat(24), senderName: 'Rafi', senderPP: PHOTO, senderProfile: { profilePic: PHOTO }, room: 'r',
  });
  await send('m1', 'secure');
  await send('m2', 'text');
  const link = await securePushAvatarUrl(ID, PHOTO);
  assert.deepEqual(pushes.mobile.map((push) => push.pushImage), [link, '']);
  assert.deepEqual(pushes.saved.map((push) => push.pushIcon), [link, '']);
  assert.deepEqual(pushes.saved.map((push) => push.icon), [PHOTO, PHOTO], 'the bell feed keeps the photo');
  assert.equal(pushes.saved[0].pushBody, '🔒 Secure message');
});
