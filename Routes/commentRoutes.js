const Router = require('express').Router()
const isAuth = require('../middlewares/isAuth')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')
const {postAddComment,updateComment,updateCommentReply,storyAddComment, postDeleteComment,addCommentReact,removeCommentReact,postCommentReply,removeCommentReply,addReplyReact,removeReplyReact} = require('../controllers/commentController')

// Every comment and reply notifies somebody. A lively talk is a few a minute.
const writeLimit = rateLimit({ windowMs: 60 * 1000, limits: [{ max: 30, key: byProfile }], message: 'Too many comments.' })
const hourLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 300, key: byProfile }], message: 'Too many comments.' })
const reactLimit = rateLimit({ windowMs: 60 * 1000, limits: [{ max: 120, key: byProfile }], message: 'Too many reactions.' })

Router.post('/addComment',isAuth,writeLimit,hourLimit,postAddComment)
Router.post('/updateComment',isAuth,updateComment)
Router.post('/updateReply',isAuth,updateCommentReply)
Router.post('/deleteComment',isAuth,postDeleteComment);
Router.post('/addReact',isAuth,reactLimit,addCommentReact);
Router.post('/addReply',isAuth,writeLimit,hourLimit,postCommentReply);
Router.post('/deleteReply',isAuth,removeCommentReply);
Router.post('/removeReact',isAuth,reactLimit,removeCommentReact);
Router.post('/reply/addReact',isAuth,reactLimit,addReplyReact);
Router.post('/reply/removeReact',isAuth,reactLimit,removeReplyReact);
Router.post('/story/addComment',isAuth,writeLimit,hourLimit,storyAddComment)


module.exports = Router;