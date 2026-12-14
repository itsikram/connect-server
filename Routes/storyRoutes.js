const Router = require('express').Router()
const {postStory,getSingleStory,deleteStory,getAllStories} = require('../controllers/storyController')
const {addStoryReact,deleteStoryReact} = require('../controllers/reactControllers')
const {storyAddComment} = require('../controllers/commentController')
const isAuth = require('../middlewares/isAuth')
const optionalAuth = require('../middlewares/optionalAuth')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

Router.get('/',optionalAuth,cacheResponse({ ttl: 20, tags: CONTENT_TAGS }),getAllStories)
Router.get('/single',optionalAuth,getSingleStory)
Router.post('/create',isAuth,postStory)
Router.post('/delete',isAuth,deleteStory)
Router.post('/addReact',isAuth,addStoryReact)
Router.post('/postComment',isAuth,storyAddComment)


module.exports = Router