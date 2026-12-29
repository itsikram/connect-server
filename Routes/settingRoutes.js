const Router = require("express").Router();
const {addSetting,getSetting,updateSetting} = require('../controllers/settingsController')
const isAuth = require('../middlewares/isAuth')
const multer = require('multer')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

// The clients let people choose a picture of up to 5 MB.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, callback) => {
        const isPicture = /^image\/(?!svg)/i.test(file.mimetype)
        if (!isPicture) req.notAPicture = true // told by updateSetting
        callback(null, isPicture)
    },
})

// Holds private per-chat settings, so only the signed-in owner gets them.
Router.get('/',isAuth,cacheResponse({ ttl: 60, tags: ['Setting'] }),getSetting)
Router.post('/',isAuth, addSetting)
Router.post('/update',isAuth, upload.single('chatBackground'), updateSetting)

module.exports = Router;