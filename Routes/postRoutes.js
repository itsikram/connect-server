const Router = require('express').Router()
const {createPost,deletePost,sharePost,getMyPosts,getNewsFeed, getSinglePost,updatePost} = require('../controllers/postController')
const multer = require('multer')
const isAuth = require('../middlewares/isAuth')
const optionalAuth = require('../middlewares/optionalAuth')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')


// The form carries text only: pictures and videos are uploaded first through
// /upload, and their addresses come here. A file part is refused (400), so
// nothing is ever written to the server's own folder.
const postFields = multer({ limits: { fieldSize: 1024 * 1024, fields: 20 } }).none()

// Nobody may fill the feeds of others. A busy person posts a few times an hour.
const postLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 100, key: byProfile }], message: 'Too many posts.' })

Router.post('/create',isAuth,postLimit,postFields,createPost)
Router.post('/share', isAuth, postLimit, sharePost)
Router.post('/delete', isAuth, deletePost)
Router.post('/update', isAuth, updatePost)
Router.get('/myPosts',isAuth,cacheResponse({ ttl: 30, tags: CONTENT_TAGS }),getMyPosts)
Router.get('/newsFeed',isAuth,cacheResponse({ ttl: 30, tags: CONTENT_TAGS }),getNewsFeed)
// optionalAuth: the post's audience decides who may read it
Router.get('/single',optionalAuth,getSinglePost)

module.exports = Router;