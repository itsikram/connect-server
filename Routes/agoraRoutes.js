const express = require('express');
const router = express.Router();
const isAuth = require('../middlewares/isAuth');
const { rateLimit, byProfile } = require('../middlewares/rateLimit');
const { isInChannel } = require('../sockets/callChannel');
const { createCluster } = require('../sockets/ludo/cluster');
const ludoSocket = require('../sockets/ludoSocket');
const chessSocket = require('../sockets/chessSocket');
const carromSocket = require('../sockets/carromSocket');
const policeSocket = require('../sockets/policeSocket');
const callbreakSocket = require('../sockets/callbreakSocket');
const poolSocket = require('../sockets/poolSocket');

// Tokens last at most a day; clients ask again for each call.
const MAX_TOKEN_SECONDS = 24 * 3600;
const MIN_TOKEN_SECONDS = 60;

// Lazy require to avoid crashing if not installed yet; throw clear error when route is hit
let RtcTokenBuilder, RtcRole;
try {
  ({ RtcTokenBuilder, RtcRole } = require('agora-access-token'));
} catch (e) {
  // noop, we will validate below
}

// A call takes one token, sharing the screen in it another one.
const tokenLimit = rateLimit({
  windowMs: 60 * 1000,
  limits: [{ max: 60, key: byProfile }],
  message: 'Too many calls.',
});

// Voice chat in a game: the channel is the name of the game and the game's id.
// Another game with voice chat needs a line here and its name in the pattern.
const GAME_CHANNEL = /^(ludo|chess|carrom|police|callbreak|pool)([a-zA-Z0-9]+)$/;
const GAMES = {
  ludo: { socket: ludoSocket },
  chess: { socket: chessSocket, path: '/__internal/chess' },
  carrom: { socket: carromSocket, path: '/__internal/carrom' },
  police: { socket: policeSocket, path: '/__internal/police' },
  callbreak: { socket: callbreakSocket, path: '/__internal/callbreak' },
  pool: { socket: poolSocket, path: '/__internal/pool' },
};

// With a token anybody can listen to a channel and talk in it: only for the
// two people of a call, and for the players of a game.
const belongsIn = async (io, channelName, me) => {
  if (isInChannel(channelName, me)) return true;
  const [, name, gameId] = GAME_CHANNEL.exec(channelName) || [];
  if (!name) return false;
  const game = createCluster(GAMES[name].socket.hostFor(io), { path: GAMES[name].path });
  const { ok, seat } = await game.call(gameId, 'state', me, { gameId });
  return ok === true && seat >= 0;
};

// Only signed-in users can get a call token.
router.post('/token', isAuth, tokenLimit, async (req, res) => {
  try {
    if (!RtcTokenBuilder || !RtcRole) {
      return res.status(500).json({ error: 'agora-access-token package not installed on server' });
    }

    const appId = process.env.AGORA_APP_ID;
    const appCertificate = process.env.AGORA_APP_CERTIFICATE;
    if (!appId || !appCertificate) {
      return res.status(500).json({ error: 'Missing AGORA_APP_ID or AGORA_APP_CERTIFICATE in environment' });
    }

    const { channelName, uid, role = 'publisher', expireInSec = 24 * 3600 } = req.body || {};

    if (!channelName || typeof channelName !== 'string' || channelName.length > 64) {
      return res.status(400).json({ error: 'channelName is required (at most 64 characters)' });
    }
    if (typeof uid === 'string' && uid.length > 255) {
      return res.status(400).json({ error: 'uid can have at most 255 characters' });
    }
    if (!(await belongsIn(req.app.get('io'), channelName, byProfile(req)))) {
      const message = 'You are not part of this call.';
      return res.status(403).json({ error: message, message });
    }

    const rtcRole = role === 'subscriber' ? RtcRole.SUBSCRIBER : RtcRole.PUBLISHER;
    const currentTs = Math.floor(Date.now() / 1000);
    const requestedSeconds = Number(expireInSec) || MAX_TOKEN_SECONDS;
    const lifetime = Math.min(MAX_TOKEN_SECONDS, Math.max(MIN_TOKEN_SECONDS, requestedSeconds));
    const privilegeExpireTs = currentTs + lifetime;

    let token;
    if (typeof uid === 'string' && uid.trim().length > 0) {
      token = RtcTokenBuilder.buildTokenWithAccount(
        appId,
        appCertificate,
        channelName,
        uid,
        rtcRole,
        privilegeExpireTs
      );
    } else {
      const numericUid = typeof uid === 'number' ? uid : 0;
      token = RtcTokenBuilder.buildTokenWithUid(
        appId,
        appCertificate,
        channelName,
        numericUid,
        rtcRole,
        privilegeExpireTs
      );
    }

    return res.json({ appId, token, channelName, uid: uid ?? 0, expireAt: privilegeExpireTs });
  } catch (err) {
    console.error('Agora token error:', err);
    return res.status(500).json({ error: 'Failed to generate token' });
  }
});

module.exports = router;