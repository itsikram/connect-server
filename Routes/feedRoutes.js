const Router = require('express').Router();
const isAuth = require('../middlewares/isAuth');
const { getRankedPosts, getRankedWatches } = require('../controllers/feedController');
const { cacheResponse, CONTENT_TAGS } = require('../utils/cacheResponse');

// The ranked pages behind these are already cached per viewer (60 s, dropped
// on any content / graph write; services/recommendationService.js). Caching
// the serialized response the same way saves re-serializing each page, the
// largest remaining cost of a feed request.
Router.get('/posts', isAuth, cacheResponse({ ttl: 30, tags: CONTENT_TAGS }), getRankedPosts);
Router.get('/watches', isAuth, cacheResponse({ ttl: 30, tags: CONTENT_TAGS }), getRankedWatches);

module.exports = Router;
