const Router = require('express').Router()
const {postStory,getSingleStory,deleteStory,getAllStories} = require('../controllers/storyController')
const {storyAddComment} = require('../controllers/commentController')
const isAuth = require('../middlewares/isAuth')
const optionalAuth = require('../middlewares/optionalAuth')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

// The same as in commentRoutes.js, where the clients send story comments
const commentLimit = rateLimit({ windowMs: 60 * 1000, limits: [{ max: 30, key: byProfile }], message: 'Too many comments.' })
// Each photo shared from the phone becomes a story of its own
const storyLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 100, key: byProfile }], message: 'Too many stories.' })

Router.get('/',optionalAuth,cacheResponse({ ttl: 20, tags: CONTENT_TAGS }),getAllStories)
Router.get('/single',optionalAuth,getSingleStory)
Router.post('/create',isAuth,storyLimit,postStory)
Router.post('/delete',isAuth,deleteStory)
Router.post('/postComment',isAuth,commentLimit,storyAddComment)


module.exports = Router