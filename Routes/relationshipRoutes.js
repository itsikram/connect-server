const Router = require('express').Router()
const isAuth = require('../middlewares/isAuth')
const {postConnectReq,postBlockConnect,postUnblockConnect,postDisconnect,postRemoveConnectReq,getConnectReq,getSentConnectReq,getProfileSuggetions,getProfileConnect,postConnectAccept,postConnectDelete,getBlockStatus,getRelationships,updateRelationships,getRequestStatus} = require('../controllers/relationshipController')
const { rateLimit, byProfile } = require('../middlewares/rateLimit')
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

// Somebody going through the suggestions asks a few dozen people
const requestLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 100, key: byProfile }], message: 'You are sending many connect requests.' })
// The other person's screens are updated each time. Clearing a long list of requests stays far below this
const changeLimit = rateLimit({ windowMs: 60 * 60 * 1000, limits: [{ max: 400, key: byProfile }], message: 'You are doing this very often.' })

Router.get('/getRequest',isAuth,cacheResponse({ ttl: 30, tags: GRAPH_TAGS }),getConnectReq)
Router.get('/getSentRequest',isAuth,cacheResponse({ ttl: 30, tags: GRAPH_TAGS }),getSentConnectReq)
Router.get('/getSuggetions',isAuth,cacheResponse({ ttl: 60, tags: GRAPH_TAGS }),getProfileSuggetions)
Router.get('/getConnects',isAuth,cacheResponse({ ttl: 30, tags: GRAPH_TAGS }),getProfileConnect)
Router.get('/block-status',isAuth,getBlockStatus)
Router.get('/relationships',isAuth,getRelationships)
Router.put('/relationships',isAuth,changeLimit,updateRelationships)
Router.get('/request-status',isAuth,getRequestStatus)
Router.post('/sendRequest',isAuth,requestLimit,postConnectReq)
Router.post('/block',isAuth,changeLimit,postBlockConnect)
Router.post('/unblock',isAuth,changeLimit,postUnblockConnect)
Router.post('/removeRequest',isAuth,changeLimit,postRemoveConnectReq)
Router.post('/reqAccept',isAuth,changeLimit,postConnectAccept)
Router.post('/reqDelete',isAuth,changeLimit,postConnectDelete)
Router.post('/disconnect',isAuth,changeLimit,postDisconnect)

module.exports = Router;
