// People nearby (utils/nearbyPeople.js): a popup when someone new on Connect
// is close by.
//
//   GET  /api/nearby          { mode }            'on' | 'off' | 'ask' (never chosen)
//   POST /api/nearby/mode     { mode: 'on'|'off' } -> { mode }
//   POST /api/nearby/here     { lat, lon, acc }   -> { mode, person }
//   POST /api/nearby/seen     { profileId }       the popup about that person was shown
//   POST /api/nearby/leave    {}                  app closed or went to the background
//
// The body uses lat / lon / acc on purpose: isAuth saves `latitude` and
// `longitude` as the profile's last location, and these positions must not be
// stored.
const Router = require('express').Router();
const isAuth = require('../middlewares/isAuth');
const { rateLimit } = require('../middlewares/rateLimit');
const store = require('../utils/nearbyStore');
const { nearby } = require('../utils/nearbyPeople');
const cache = require('../utils/cache');

const byProfile = (req) => String(req.profile?.id || req.profile?._id || '');
// An open app reports every three minutes, at most once a minute. This leaves
// room for a few devices, and stops a script that tries places one by one.
const hereLimit = [
    rateLimit({ windowMs: 60 * 1000, limits: [{ max: 6, key: byProfile }], message: 'Too many requests.' }),
    rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 120, key: byProfile }], message: 'Too many requests.' }),
];
const writeLimit = rateLimit({
    windowMs: 60 * 1000,
    limits: [{ max: 30, key: byProfile }],
    message: 'Too many requests.',
});

Router.get('/', isAuth, async (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store');
        return res.json({ mode: await store.getMode(byProfile(req)) });
    } catch (error) {
        return next(error);
    }
});

Router.post('/mode', isAuth, writeLimit, async (req, res, next) => {
    try {
        const profileId = byProfile(req);
        const mode = store.normalizeMode(req.body?.mode);
        if (!mode) return res.status(400).json({ message: 'Invalid choice. Use on or off' });
        await store.setMode(profileId, mode);
        if (mode !== 'on') nearby(req.app.get('io')).leave(profileId);
        // The Settings screen reads this choice with the other settings.
        cache.invalidateModels(['Setting']);
        return res.json({ mode });
    } catch (error) {
        return next(error);
    }
});

Router.post('/here', isAuth, hereLimit, async (req, res, next) => {
    try {
        const result = await nearby(req.app.get('io')).here(byProfile(req), req.body);
        return res.json({ mode: result.mode, person: result.person || null });
    } catch (error) {
        return next(error);
    }
});

Router.post('/seen', isAuth, writeLimit, async (req, res, next) => {
    try {
        const seenId = req.body?.profileId;
        if (!store.validId(seenId)) return res.status(400).json({ message: 'profileId is required' });
        await nearby(req.app.get('io')).seen(byProfile(req), seenId);
        return res.json({ ok: true });
    } catch (error) {
        return next(error);
    }
});

Router.post('/leave', isAuth, writeLimit, (req, res) => {
    nearby(req.app.get('io')).leave(byProfile(req));
    return res.json({ ok: true });
});

module.exports = Router;
