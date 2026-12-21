const Router = require('express').Router()
const isAuth = require('../middlewares/isAuth')
const { reportPost, reportProfile, reportContent } = require('../controllers/reportController')

Router.post('/post', isAuth, reportPost)
Router.post('/profile', isAuth, reportProfile)
Router.post('/content', isAuth, reportContent)

module.exports = Router
