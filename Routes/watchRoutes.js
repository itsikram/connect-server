const Router = require('express').Router()
const {createWatch,deleteWatch,getMyWatchs,getRelatedWatchs,searchWatches,getProfileWatch, getSingleWatch,updateWatch,shareWatch} = require('../controllers/watchController')
const isAuth = require('../middlewares/isAuth')
const optionalAuth = require('../middlewares/optionalAuth')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

// The same as in postRoutes.js, and as many searches as in searchRoutes.js
const postLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 100, key: byProfile }], message: 'Too many videos.' })
const searchLimit = rateLimit({ windowMs: 60 * 1000, limits: [{ max: 120, key: byProfile }], message: 'Too many searches.' })

// Video is uploaded separately via /upload/video; create only receives JSON metadata.
Router.post('/create', isAuth, postLimit, createWatch)
Router.post('/delete', isAuth, deleteWatch)
Router.post('/update',isAuth, updateWatch)
Router.get('/myWatchs',isAuth,cacheResponse({ ttl: 30, tags: CONTENT_TAGS }),getMyWatchs)
// In the order of the person's video feed: hiding a video or snoozing its
// author changes this answer too.
Router.get('/related',isAuth,cacheResponse({ ttl: 60, tags: [...CONTENT_TAGS, 'FeedFeedback'] }),getRelatedWatchs)
Router.get('/search',isAuth,searchLimit,searchWatches)
// optionalAuth (before the cache, whose key is per viewer): the audience decides who may see a watch
Router.get('/profileWatch',optionalAuth,cacheResponse({ ttl: 30, tags: CONTENT_TAGS }),getProfileWatch)
Router.get('/single',optionalAuth,getSingleWatch)
Router.post('/share', isAuth, postLimit, shareWatch)

module.exports = Router;

