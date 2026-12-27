const Router = require('express').Router()
const {postAddReact,postRemoveReact} = require('../controllers/reactControllers')
const isAuth = require('../middlewares/isAuth')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')

// Far more than a quick scroll through the feed with a like on everything
const reactLimit = rateLimit({ windowMs: 60 * 1000, limits: [{ max: 120, key: byProfile }], message: 'Too many reactions.' })

Router.post('/addReact',isAuth,reactLimit,postAddReact)
Router.post('/removeReact',isAuth,reactLimit,postRemoveReact)



module.exports = Router