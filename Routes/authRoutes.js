const Router = require("express").Router();
const {signUp,login,googleSignIn,changePass,deleteAccount,changeEmail,forgotPassword,resetPassword,faceRegister,faceRemove,faceLogin,faceWarmup,logout,deviceEnroll,deviceLogin,deviceRemove} = require('../controllers/authControllers')
const { getSession, renewSession } = require('../controllers/sessionController')
const isAuth = require('../middlewares/isAuth')
const { passwordLimit, signupLimit, emailLimit, resetLimit } = require('../middlewares/rateLimit')

const faceLoginAttempts = new Map();
const faceLoginFingerprints = new Map();
const faceLoginRateLimit = (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    // Mobile carriers put many people behind one address, successful logins
    // count too, and the web retries a missed blink by itself.
    const maxAttempts = 30;
    for (const [fingerprint, timestamp] of faceLoginFingerprints) {
        if (now - timestamp >= windowMs) faceLoginFingerprints.delete(fingerprint);
    }
    const frames = req.body?.frames;
    const crypto = require("crypto");
    const fingerprint = Array.isArray(frames) && frames.length > 0
        ? crypto.createHash("sha256").update(JSON.stringify(frames)).digest("hex")
        : null;
    if (fingerprint) {
        if (faceLoginFingerprints.has(fingerprint)) {
            return res.status(409).json({
                success: false,
                message: "This face capture has already been used. Please capture a new sequence.",
            });
        }
    }

    const recent = (faceLoginAttempts.get(key) || []).filter((timestamp) => now - timestamp < windowMs);
    if (recent.length >= maxAttempts) {
        const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
            success: false,
            message: `Too many face login attempts. Please try again in ${Math.ceil(retryAfterSeconds / 60)} minutes.`,
        });
    }

    recent.push(now);
    faceLoginAttempts.set(key, recent);
    if (fingerprint) faceLoginFingerprints.set(fingerprint, now);
    next();
};

// Device sign-in secrets are 256-bit random values, so this only stops a
// client from hammering the endpoint.
const deviceLoginAttempts = new Map();
const deviceLoginRateLimit = (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const recent = (deviceLoginAttempts.get(key) || []).filter((timestamp) => now - timestamp < windowMs);
    if (recent.length >= 60) {
        const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
            success: false,
            message: `Too many sign-in attempts. Please try again in ${Math.ceil(retryAfterSeconds / 60)} minutes.`,
        });
    }
    recent.push(now);
    deviceLoginAttempts.set(key, recent);
    if (deviceLoginAttempts.size > 5000) {
        for (const [ip, stamps] of deviceLoginAttempts) {
            if (!stamps.length || now - stamps[stamps.length - 1] >= windowMs) deviceLoginAttempts.delete(ip);
        }
    }
    next();
};

Router.post('/signup', signupLimit(), signUp)
Router.post('/login', passwordLimit(), login)
Router.post('/logout', logout)
// Accounts kept signed in on a device (account switcher)
Router.get('/session', isAuth, getSession)
Router.post('/session/renew', isAuth, renewSession)
Router.post('/face/register', isAuth, faceRegister)
Router.post('/face/remove', isAuth, faceRemove)
Router.post('/face/login', faceLoginRateLimit, faceLogin)
Router.post('/face/warmup', faceWarmup)
Router.post('/device/enroll', isAuth, deviceEnroll)
Router.post('/device/login', deviceLoginRateLimit, deviceLogin)
Router.post('/device/remove', isAuth, deviceRemove)
Router.post('/google-signin',googleSignIn)
Router.post('/forgot-password', emailLimit(), forgotPassword)
Router.post('/reset-password/:token', resetLimit(), resetPassword)
Router.post('/delete', isAuth, deleteAccount)
Router.post('/changePass',isAuth,changePass)
Router.post('/changeEmail',isAuth,changeEmail)

module.exports = Router;