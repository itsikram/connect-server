const Router = require('express').Router();
const isAuth = require('../middlewares/isAuth');
const requireFeatureFlag = require('../middlewares/requireFeatureFlag');
const {
  startFacebookDownload,
  getFacebookInfo,
  getFacebookProgress,
} = require('../controllers/fbDownloadController');

// Same admin switch as YouTube downloads.
const requireDownloads = requireFeatureFlag('ytDownloadEnabled', 'Video downloads are turned off.');

Router.post('/start', requireDownloads, isAuth, startFacebookDownload);
Router.post('/info', requireDownloads, isAuth, getFacebookInfo);
Router.get('/progress/:progressId', getFacebookProgress);

module.exports = Router;
