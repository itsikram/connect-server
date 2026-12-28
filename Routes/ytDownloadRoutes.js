const Router = require('express').Router();
const optionalAuth = require('../middlewares/optionalAuth');
const requireFeatureFlag = require('../middlewares/requireFeatureFlag');
const { rateLimit, byProfile } = require('../middlewares/rateLimit');
const {
  startDownload,
  getProgress,
  searchVideos,
  streamLink,
  streamFile,
} = require('../controllers/ytDownloadController');

const requireYtDownloads = requireFeatureFlag('ytDownloadEnabled', 'YouTube downloads are turned off.');

Router.get('/download', requireYtDownloads, optionalAuth, startDownload);
Router.get('/progress/:progressId', getProgress);
Router.get('/youtube/search', optionalAuth, searchVideos);

// A video plays as a stream while its download is on the way. The link is for
// a signed-in person; the files of the stream carry that link's ticket.
const streamLinkLimit = rateLimit({
  windowMs: 60 * 1000,
  limits: [{ max: 40, key: byProfile }],
  message: 'Too many videos at once.',
});
Router.get('/stream-link', requireYtDownloads, optionalAuth, streamLinkLimit, streamLink);
Router.get('/stream/:ticket/:file', streamFile);

// Videos are uploaded to Cloudinary — no public /files static serving

module.exports = Router;
