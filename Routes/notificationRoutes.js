const Router = require("express").Router();
const {
  getNotifications,
  deleteAllNotifications,
  deleteNotification,
  notificationView,
  notificationViewAll,
  registerDeviceToken,
  unregisterDeviceToken,
  unregisterAllOtherDeviceTokens,
  sendTestPush,
  getNewNotifications,
  rejectIncomingCallFromPush,
  notifyIncomingCallRingingFromPush,
  incomingCallState,
  resolveLudoInviteNotifications,
  resolveChessInviteNotifications,
  resolveCarromInviteNotifications,
  resolvePoliceInviteNotifications,
  resolveCallbreakInviteNotifications,
  resolvePoolInviteNotifications,
} = require("../controllers/notificationController");
const isAuth = require("../middlewares/isAuth");
const { cacheResponse, GRAPH_TAGS, CONTENT_TAGS, MESSAGE_TAGS, NOTIFICATION_TAGS } = require('../utils/cacheResponse')

// No POST "/": it let any user put any text and link into anyone's feed, and
// neither client called it. Notifications come from saveNotification only.
Router.post("/view", isAuth, notificationView);
Router.post("/token/register", isAuth, registerDeviceToken);
Router.post("/token/unregister", isAuth, unregisterDeviceToken);
Router.post(
  "/token/unregister-all-others",
  isAuth,
  unregisterAllOtherDeviceTokens,
);
Router.post("/send-test", isAuth, sendTestPush);
Router.post("/call/reject-push", isAuth, rejectIncomingCallFromPush);
Router.post("/call/notify-ringing", isAuth, notifyIncomingCallRingingFromPush);
Router.post("/call/state", isAuth, incomingCallState);
Router.post("/viewall", isAuth, notificationViewAll);
Router.get("/", isAuth, cacheResponse({ ttl: 15, tags: NOTIFICATION_TAGS }), getNotifications);
Router.get("/new", isAuth, getNewNotifications);
Router.post("/delete", isAuth, deleteNotification);
Router.post("/deleteall", isAuth, deleteAllNotifications);
Router.post("/resolve-ludo-invite", isAuth, resolveLudoInviteNotifications);
Router.post("/resolve-chess-invite", isAuth, resolveChessInviteNotifications);
Router.post("/resolve-carrom-invite", isAuth, resolveCarromInviteNotifications);
Router.post("/resolve-police-invite", isAuth, resolvePoliceInviteNotifications);
Router.post("/resolve-callbreak-invite", isAuth, resolveCallbreakInviteNotifications);
Router.post("/resolve-pool-invite", isAuth, resolvePoolInviteNotifications);

module.exports = Router;
