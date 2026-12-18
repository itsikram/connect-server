const Router = require('express').Router();
const isAuth = require('../middlewares/isAuth');
const {
    getRankedPosts,
    getRankedWatches,
    postFeedback,
    getPreferences,
    updatePreferences,
    markSeen,
} = require('../controllers/feedController');
const { cacheResponse, CONTENT_TAGS } = require('../utils/cacheResponse');

// The pages behind these are already kept per viewer (services/feed/
// feedService.js, services/recommendationService.js). Keeping the serialized
// response as well saves re-serializing each page, the largest remaining cost
// of a feed request. A person's feed choices (hide, snooze, topics) are part
// of the posts response, so a change to them drops it too.
const cachedPosts = cacheResponse({ ttl: 30, tags: [...CONTENT_TAGS, 'FeedFeedback'] });
// A pull to refresh asks for a new ranking: never answer it from the copy.
const postsCache = (req, res, next) => (req.query.refresh === '1' ? next() : cachedPosts(req, res, next));

Router.get('/posts', isAuth, postsCache, getRankedPosts);
Router.get('/watches', isAuth, cacheResponse({ ttl: 30, tags: CONTENT_TAGS }), getRankedWatches);

Router.post('/feedback', isAuth, postFeedback);
Router.post('/seen', isAuth, markSeen);
Router.get('/preferences', isAuth, getPreferences);
Router.post('/preferences', isAuth, updatePreferences);

module.exports = Router;
