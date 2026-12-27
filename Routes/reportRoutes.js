const Router = require('express').Router()
const isAuth = require('../middlewares/isAuth')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')
const { reportPost, reportProfile, reportContent } = require('../controllers/reportController')

// Most people never report anything; somebody who is harassed a handful in a row
const HOUR = 60 * 60 * 1000
const hourLimit = rateLimit({ windowMs: HOUR, limits: [{ max: 20, key: byProfile }], message: 'Too many reports.' })
const dayLimit = rateLimit({ windowMs: 24 * HOUR, limits: [{ max: 60, key: byProfile }], message: 'Too many reports.' })
const reportLimit = [hourLimit, dayLimit]

Router.post('/post', isAuth, reportLimit, reportPost)
Router.post('/profile', isAuth, reportLimit, reportProfile)
Router.post('/content', isAuth, reportLimit, reportContent)

module.exports = Router
