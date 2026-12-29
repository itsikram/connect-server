const Router = require("express").Router();
const {signUp,login,googleSignIn,changePass,deleteAccount,changeEmail,forgotPassword,resetPassword,faceRegister,faceRemove,faceLogin,faceWarmup,logout,deviceEnroll,deviceLogin,deviceRemove} = require('../controllers/authControllers')
const { getSession, renewSession } = require('../controllers/sessionController')
const isAuth = require('../middlewares/isAuth')
const { rateLimit, byIp, byProfile, byIpAndAccount, passwordLimit, signupLimit, emailLimit, resetLimit } = require('../middlewares/rateLimit')
const crypto = require('crypto')

const MINUTE = 60 * 1000;
// Face and fingerprint sign-in: only refused attempts count. Mobile carriers
// put many people behind one address, and the web retries a missed blink itself.
const faceLoginLimit = rateLimit({
    windowMs: 15 * MINUTE,
    countStatuses: [400, 401, 403, 409, 413],
    limits: [{ max: 30, key: byIp }],
    message: 'Too many face login attempts.',
});
const deviceLoginLimit = rateLimit({
    windowMs: 15 * MINUTE,
    countStatuses: [400, 401],
    limits: [{ max: 60, key: byIp }],
    message: 'Too many sign-in attempts.',
});
const googleLimit = rateLimit({ windowMs: 15 * MINUTE, limits: [{ max: 120, key: byIp }], message: 'Too many sign-in attempts.' });
// Checking a password costs the server a lot of work, right or wrong.
const loginCountLimit = rateLimit({ windowMs: 15 * MINUTE, limits: [{ max: 60, key: byIpAndAccount }], message: 'Too many sign-in attempts.' });
// Changing the password or e-mail address, deleting the account: 400 is also
// the answer to a wrong password.
const ownerCheckLimit = rateLimit({ windowMs: 15 * MINUTE, countStatuses: [400], limits: [{ max: 10, key: byProfile }], message: 'Too many attempts.' });
const passwordChangeLimit = rateLimit({ windowMs: 60 * MINUTE, countStatuses: [200, 202], limits: [{ max: 10, key: byProfile }], message: 'Too many changes.' });
const enrollLimit = (what) => rateLimit({ windowMs: 60 * MINUTE, limits: [{ max: 20, key: byProfile }], message: `Too many ${what} attempts.` });

// The same recording never signs anybody in twice.
const usedFaceCaptures = new Map();
const refuseUsedCapture = (req, res, next) => {
    const frames = req.body?.frames;
    if (!Array.isArray(frames) || !frames.length) return next();
    const now = Date.now();
    for (const [capture, until] of usedFaceCaptures) if (until <= now) usedFaceCaptures.delete(capture);
    const capture = crypto.createHash('sha256').update(JSON.stringify(frames)).digest('hex');
    if (usedFaceCaptures.has(capture)) {
        return res.status(409).json({
            success: false,
            message: 'This face capture has already been used. Please capture a new sequence.',
        });
    }
    usedFaceCaptures.set(capture, now + 15 * MINUTE);
    return next();
};

Router.post('/signup', signupLimit(), signUp)
Router.post('/login', passwordLimit(), loginCountLimit, login)
Router.post('/logout', logout)
// Accounts kept signed in on a device (account switcher)
Router.get('/session', isAuth, getSession)
Router.post('/session/renew', isAuth, renewSession)
Router.post('/face/register', isAuth, enrollLimit('face registration'), faceRegister)
Router.post('/face/remove', isAuth, faceRemove)
Router.post('/face/login', faceLoginLimit, refuseUsedCapture, faceLogin)
Router.post('/face/warmup', faceWarmup)
Router.post('/device/enroll', isAuth, enrollLimit('fingerprint setup'), deviceEnroll)
Router.post('/device/login', deviceLoginLimit, deviceLogin)
Router.post('/device/remove', isAuth, deviceRemove)
Router.post('/google-signin', googleLimit, googleSignIn)
Router.post('/forgot-password', emailLimit(), forgotPassword)
Router.post('/reset-password/:token', resetLimit(), resetPassword)
Router.post('/delete', isAuth, ownerCheckLimit, deleteAccount)
Router.post('/changePass', isAuth, ownerCheckLimit, passwordChangeLimit, changePass)
Router.post('/changeEmail', isAuth, ownerCheckLimit, passwordChangeLimit, changeEmail)

module.exports = Router;