const Router = require('express').Router();
const isAuth = require('../middlewares/isAuth');
const requireFeatureFlag = require('../middlewares/requireFeatureFlag');
const { rateLimit, byProfile } = require('../middlewares/rateLimit');
const {
  startFacebookDownload,
  getFacebookInfo,
  getFacebookProgress,
} = require('../controllers/fbDownloadController');

// Same admin switch as YouTube downloads.
const requireDownloads = requireFeatureFlag('ytDownloadEnabled', 'Video downloads are turned off.');

const infoLimit = rateLimit({ windowMs: 10 * 60 * 1000, limits: [{ max: 20, key: byProfile }], message: 'Too many Facebook links.' });

Router.post('/start', requireDownloads, isAuth, startFacebookDownload);
Router.post('/info', requireDownloads, isAuth, infoLimit, getFacebookInfo);
Router.get('/progress/:progressId', getFacebookProgress);

module.exports = Router;
