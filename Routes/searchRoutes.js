const Router = require('express').Router()
const {getSearchResult} = require('../controllers/searchControllers')
const optionalAuth = require('../middlewares/optionalAuth')
const { rateLimit, byIp, byProfile } = require('../middlewares/rateLimit')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

// Each new search reads whole tables. Typing a name asks a few times, not
// twice a second for a minute; many phones can share one address.
const searchLimit = rateLimit({
    windowMs: 60 * 1000,
    limits: [
        { max: 120, key: byProfile },
        { max: 300, key: (req) => (byProfile(req) ? '' : byIp(req)) },
    ],
    message: 'Too many searches.',
})

// optionalAuth before the cache (its key is per viewer): post / video results follow their audience
Router.get('/',optionalAuth,cacheResponse({ ttl: 30, tags: CONTENT_TAGS }),searchLimit,getSearchResult)
// Router.post('/removeReact',isAuth,postRemoveReact)


module.exports = Router