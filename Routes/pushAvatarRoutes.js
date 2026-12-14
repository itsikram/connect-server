const Router = require('express').Router();
const { prisma } = require('../utils/db');
const { asId } = require('../utils/ids');
const { lockedAvatar, plainLock } = require('../utils/securePushAvatar');

// Phones give a notification picture about 5 seconds; after this the lock
// alone is sent, and the photo is ready for the next message.
const READY_WITHIN_MS = 3500;

const late = () =>
  new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error('not ready in time')), READY_WITHIN_MS).unref();
  });

// Public like the profile photos themselves: push services, phones and
// browsers fetch it without signing in, and it shows less than the photo does.
Router.get('/secure/:file', async (req, res) => {
  const profileId = asId(String(req.params.file).replace(/\.jpg$/i, ''));
  if (!profileId) return res.status(404).end();
  try {
    const profile = await prisma.profile.findUnique({ where: { id: profileId }, select: { profilePic: true } });
    if (!profile) return res.status(404).end();

    let complete = true;
    const image = await Promise.race([lockedAvatar(profile.profilePic), late()]).catch(() => {
      complete = false;
      return plainLock();
    });
    res.set({
      'Content-Type': 'image/jpeg',
      // The push link changes with the photo (?v=); without it the link is
      // the same for every photo, so it must be checked again.
      'Cache-Control': !complete ? 'no-store' : req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    return res.send(image);
  } catch (error) {
    console.error('[secure-push] picture failed:', error?.message || error);
    return res.status(502).end();
  }
});

module.exports = Router;
