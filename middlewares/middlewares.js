const express = require("express")
const morgan = require('morgan')
const bodyParser = require('body-parser')
const cors = require('cors')
const path = require('path')

const {createProxyMiddleware} = require("http-proxy-middleware")

// Global request logging intentionally disabled to keep debug.log focused on Ludo state only.
const noCacheForLocalhost = (req, res, next) => {
    const hostname = req.hostname || req.get('host')?.split(':')[0];
    const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
    
    if (isLocalhost) {
        res.set({
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0'
        });
    }
    next();
};

// API calls never map to a file, so don't make every one of them stat the
// disk in each static folder before reaching its route.
const staticExceptApi = (handler) => (req, res, next) =>
    (req.path.startsWith('/api/') ? next() : handler(req, res, next));

// In production every log line is a synchronous write to the host's log file,
// made on the single API thread for each request. There only failed (4xx/5xx)
// and slow requests are logged, unless LOG_REQUESTS=1.
const SLOW_REQUEST_MS = Number(process.env.LOG_SLOW_REQUEST_MS) || 1000;
const logOnlyNotable = () =>
    process.env.NODE_ENV === "production" && process.env.LOG_REQUESTS !== "1";
const isNotable = (req, res) =>
    res.statusCode >= 400 || Number(morgan["response-time"](req, res)) >= SLOW_REQUEST_MS;

// Requests are small; only these carry pictures inside the JSON (AI photos,
// face capture) or whole tables (the data import).
const BIG_JSON = /^\/api\/(ai-chat|auth\/face|data-import)(\/|$)/;
const smallJson = bodyParser.json({limit: '2mb'});
const bigJson = bodyParser.json({limit: '25mb'});
const jsonBody = (req, res, next) => (BIG_JSON.test(req.path) ? bigJson : smallJson)(req, res, next);

// Addresses can carry secrets (reset links, passwords, positions), so the log
// gets only the page.
const logAddress = (url) =>
    String(url || "").split("?")[0].replace(/(\/reset-password\/)[^/]+/, "$1***");
morgan.token("url", (req) => logAddress(req.originalUrl || req.url));

const middilewares = [
    morgan("dev", {
        skip: (req, res) => {
            const url = req.originalUrl || req.url || "";
            if (
                url.startsWith("/health") ||
                url.startsWith("/api/health") ||
                // The address carries a sign-in code
                url.startsWith("/api/personal-drive/callback") ||
                url.startsWith("/api/admin/gdrive/callback") ||
                url.startsWith("/__internal/")
            ) {
                return true;
            }
            return logOnlyNotable() && !isNotable(req, res);
        },
    }),
    noCacheForLocalhost, // Add no-cache headers for localhost before static files
    staticExceptApi(express.static('public')),
    staticExceptApi(express.static(path.join(__dirname, "/routes/build"))),
    bodyParser.urlencoded({extended: true, limit: '2mb'}),
    jsonBody,
    cors({
        origin: '*',
        
    })

]

module.exports = app => {
    middilewares.forEach(m => {
        app.use(m)
    })
    
}
module.exports.logAddress = logAddress;