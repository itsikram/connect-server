const Router = require("express").Router();
const dotenv = require("dotenv");

dotenv.config();
const {getData,updateData} = require('../controllers/connectController')
const { getClientServerConfig } = require('../controllers/serverSettingsController')
const phoneCall = require('../phoneCall')
const isAdminRole = require('../middlewares/isAdminRole')
const crypto = require('crypto')
const { passcheckLimit } = require('../middlewares/rateLimit')
Router.get('/',getData)
// App-wide settings (APK link, maintenance mode...): admins only
Router.put('/', isAdminRole, updateData)
// Live servers the web and Expo clients should use (set in admin → Settings → Servers).
Router.get('/server-config', getClientServerConfig)
// Quick apps on the Menu page (set in admin → Quick Apps)
Router.get('/quick-apps', require('../controllers/quickAppsController').getPublicQuickApps)
// Every Android APK version, newest first, for the web download page
Router.get('/apk-versions', require('../controllers/apkController').listVersionsPublic)

// GET /ios-profile is mounted in index.js (utils/iosProfile.js), before the database check.
// Places a paid phone call: admins only, and never by just opening an address.
Router.post('/phone-call', isAdminRole, (req, res) => {
    if (!phoneCall.isConfigured()) {
        return res.status(503).json({ message: 'Phone calls are not configured (INFOBIP_API_KEY)' })
    }
    const { to, from, text } = req.body || {}
    if (typeof to !== 'string' || !/^\+?\d{6,16}$/.test(to)) {
        return res.status(400).json({ message: 'to is required' })
    }
    phoneCall.phoneCall(to, typeof from === 'string' ? from : null, String(text || '').slice(0, 500))
    return res.status(200).json({message: 'Phone call sent'})
});
Router.get("/passcheck", passcheckLimit(), async (req, res) => {
    try {
        const { pass } = req.query;

        if (!pass) {
            return res.status(400).json({
                success: false,
                message: "Password is required"
            });
        }
        const expected = String(process.env.GOLDUPPASS || '');
        if (!expected) {
            return res.status(503).json({
                success: false,
                message: "Password check is not configured"
            });
        }

        const a = Buffer.from(String(pass));
        const b = Buffer.from(expected);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
            return res.json({
                success: true,
                message: "Password matched"
            });
        } else {
            return res.status(401).json({
                success: false,
                message: "Invalid password"
            });
        }

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Server error"
        });
    }
});

module.exports = Router;