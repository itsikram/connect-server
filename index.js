const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const dns = require("dns");
// Local DNS (e.g. 192.168.1.1) often refuses or stalls lookups for external
// services (Cloudinary, Firebase, AI providers); prefer public resolvers.
// Shared hosts (e.g. GoDaddy cPanel) may block outbound DNS to public
// resolvers, so this can be turned off with USE_PUBLIC_DNS=false.
if (process.env.USE_PUBLIC_DNS !== "false") {
  try {
    dns.setServers(["8.8.8.8", "8.8.4.4", "1.1.1.1"]);
  } catch (_) {
    /* ignore if unsupported */
  }
}

// Without it every sign-in fails and stored data would be encrypted with a
// publicly known fallback key, so refuse to start.
if (!String(process.env.JWT_SECRET_KEY || "").trim()) {
  console.error("JWT_SECRET_KEY is not set; refusing to start.");
  process.exit(1);
}

const express = require("express");
const compression = require("compression");
const PORT = process.env.PORT || 4000;
const { connectMySQL, isMySQLReady } = require("./config/prisma");
const socketIo = require("socket.io");
const { createServer } = require("http");
const cors = require("cors");
const middilewares = require("./middlewares/middlewares");
const routes = require("./Routes/routes");
const agoraRoutes = require("./Routes/agoraRoutes");
const ytDownloadRoutes = require("./Routes/ytDownloadRoutes");
let app = express();
app.set("trust proxy", 1);
// API consumers do not maintain an HTTP cache. ETags therefore cause
// body-less 304 responses that the mobile client cannot use.
app.disable("etag");
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
const socketHandler = require("./sockets/socketHandler");
const {
  attachExpressionBridge,
  checkFaceApi,
  isBridgeEnabled: isExpressionBridgeEnabled,
  issueExpressionToken,
  publicOriginOf,
} = require("./sockets/expressionBridge");
const { initializeSpeechWebSocketServer } = require("./speech/speechWsServer");
const httpServer = createServer(app);
const admin = require("firebase-admin");
const fs = require("fs");
const { startUnseenMessageReminderWorker } = require("./utils/unseenMessageReminderWorker");
const { startDailyPromptWorker } = require("./utils/dailyPromptWorker");
const { startOfficialConnectWorker } = require("./utils/officialConnect");
const { startFitnessReminderWorker } = require("./utils/fitnessReminderWorker");
const { startTaskReminderWorker } = require("./utils/taskReminderWorker");
const { startAiAutoPostWorker } = require("./utils/aiAutoPostWorker");
const { startAiStudioWorker } = require("./utils/aiStudioWorker");
const { startCpuSampler, getMetrics } = require("./utils/cpuMetrics");
const {
  attachPeerAdapter,
  attachPeerRelayRoute,
} = require("./utils/peerSocketAdapter");
const isAuth = require("./middlewares/isAuth");
// Diagnostics and test pushes below need an admin token (Authorization header).
const isAdminRole = require("./middlewares/isAdminRole");
const { sendBump } = require("./controllers/messageController");
const {
  getCobaltConfig,
  applyCobaltUrl,
} = require("./utils/cobaltTunnelSync");
const {
  getFaceServiceConfig,
  applyFaceServiceUrl,
} = require("./utils/faceServiceSync");
const { getExpoControlConfig, applyExpoControlUrl } = require("./utils/expoControlSync");
const { prisma, jsonArray } = require("./utils/db");
const { startDbCleanupWorker } = require("./utils/dbCleanupWorker");
const { startSecureMessageWorker } = require("./utils/secureMessages");

const normalizeMultilineEnv = (value = "") =>
  String(value).replace(/\\n/g, "\n");

const getServiceAccountFromSplitEnv = () => {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;

  if (!projectId || !privateKey || !clientEmail) {
    return null;
  }

  return {
    type: process.env.FIREBASE_TYPE || "service_account",
    project_id: projectId,
    private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
    private_key: normalizeMultilineEnv(privateKey),
    client_email: clientEmail,
    client_id: process.env.FIREBASE_CLIENT_ID,
    auth_uri:
      process.env.FIREBASE_AUTH_URI ||
      "https://accounts.google.com/o/oauth2/auth",
    token_uri:
      process.env.FIREBASE_TOKEN_URI || "https://oauth2.googleapis.com/token",
    auth_provider_x509_cert_url:
      process.env.FIREBASE_AUTH_PROVIDER_X509_CERT_URL ||
      "https://www.googleapis.com/oauth2/v1/certs",
    client_x509_cert_url: process.env.FIREBASE_CLIENT_X509_CERT_URL,
    universe_domain: process.env.FIREBASE_UNIVERSE_DOMAIN || "googleapis.com",
  };
};

/** Android google-services.json shape — not valid for GOOGLE_APPLICATION_CREDENTIALS / Admin SDK */
const isGoogleServicesClientJson = (obj) =>
  obj &&
  typeof obj === "object" &&
  obj.project_info &&
  Array.isArray(obj.client) &&
  obj.type !== "service_account";

const isServiceAccountKeyJson = (obj) =>
  obj &&
  typeof obj === "object" &&
  obj.type === "service_account" &&
  typeof obj.private_key === "string" &&
  typeof obj.client_email === "string";

const withNormalizedPrivateKey = (sa) => {
  if (!sa || typeof sa.private_key !== "string") return sa;
  return { ...sa, private_key: normalizeMultilineEnv(sa.private_key) };
};

/** Relative paths resolve next to this file (not process.cwd()), so .env can use `serviceAccountKeys.json`. */
const resolveCredentialsPathRelativeToServer = (p) => {
  if (!p || typeof p !== "string") return "";
  const stripped = p.replace(/^['"]|['"]$/g, "").trim();
  if (!stripped) return "";
  return path.isAbsolute(stripped) ? stripped : path.join(__dirname, stripped);
};

const loadServiceAccountFromEnvJson = () => {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  const trimmed = raw && typeof raw === "string" ? raw.trim() : "";
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isServiceAccountKeyJson(parsed)) {
        return { ok: true, serviceAccount: withNormalizedPrivateKey(parsed) };
      }
      console.warn(
        "FIREBASE_SERVICE_ACCOUNT: JSON is not a valid service_account key (type, private_key, client_email).",
      );
    } catch (e) {
      console.warn(
        "FIREBASE_SERVICE_ACCOUNT JSON.parse failed:",
        e && e.message ? e.message : e,
        "— Dotenv only keeps the first line unless the whole value is one quoted block; use minified one-line JSON, FIREBASE_SERVICE_ACCOUNT_BASE64, GOOGLE_APPLICATION_CREDENTIALS=path, or serviceAccountKeys.json beside index.js.",
      );
    }
  }
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (b64 && String(b64).trim()) {
    try {
      const parsed = JSON.parse(
        Buffer.from(String(b64).trim(), "base64").toString("utf8"),
      );
      if (isServiceAccountKeyJson(parsed)) {
        return { ok: true, serviceAccount: withNormalizedPrivateKey(parsed) };
      }
      console.warn(
        "FIREBASE_SERVICE_ACCOUNT_BASE64: decoded JSON is not a valid service_account key.",
      );
    } catch (e) {
      console.warn(
        "FIREBASE_SERVICE_ACCOUNT_BASE64 decode/parse failed:",
        e && e.message ? e.message : e,
      );
    }
  }
  return { ok: false };
};

/**
 * GOOGLE_APPLICATION_CREDENTIALS: filesystem path to a service account key JSON, **or** the same
 * JSON as a single-line/multiline string in env (not google-services.json — that has no private key).
 */
const evaluateAdcCredentialsFile = (adcPath) => {
  if (!adcPath || !fs.existsSync(adcPath)) {
    return { ok: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(adcPath, "utf8"));
    if (isGoogleServicesClientJson(parsed)) {
      return { ok: false, issue: "google_services_client" };
    }
    if (!isServiceAccountKeyJson(parsed)) {
      return { ok: false, issue: "not_service_account" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, issue: "parse_error", err: e };
  }
};

const logAdcFileProblems = (adcPath, evalResult) => {
  if (!evalResult || evalResult.ok || !evalResult.issue) {
    return;
  }
  if (evalResult.issue === "google_services_client") {
    console.warn(
      "GOOGLE_APPLICATION_CREDENTIALS points to google-services.json (Android client config). " +
        "That file has no private key. Use a service account JSON, or rely on FIREBASE_* env vars / serviceAccountKey.json.",
    );
  } else if (evalResult.issue === "not_service_account") {
    console.warn(
      "GOOGLE_APPLICATION_CREDENTIALS file is not a valid service account key JSON " +
        '(expected type "service_account", private_key, client_email). Skipping ADC path mode.',
    );
  } else if (evalResult.issue === "parse_error") {
    const e = evalResult.err;
    console.warn(
      "Could not read/parse GOOGLE_APPLICATION_CREDENTIALS file:",
      e && e.message ? e.message : e,
    );
  }
};

const evaluateAdcCredentialsJsonString = (raw) => {
  if (!raw || typeof raw !== "string" || !raw.trim().startsWith("{")) {
    return { ok: false };
  }
  try {
    const parsed = JSON.parse(raw.trim());
    if (isGoogleServicesClientJson(parsed)) {
      return { ok: false, issue: "google_services_client" };
    }
    if (!isServiceAccountKeyJson(parsed)) {
      return { ok: false, issue: "not_service_account" };
    }
    return { ok: true, serviceAccount: withNormalizedPrivateKey(parsed) };
  } catch (e) {
    return { ok: false, issue: "parse_error", err: e };
  }
};

const logAdcInlineJsonProblems = (evalResult) => {
  if (!evalResult || evalResult.ok || !evalResult.issue) {
    return;
  }
  if (evalResult.issue === "google_services_client") {
    console.warn(
      "GOOGLE_APPLICATION_CREDENTIALS is inline JSON but looks like google-services.json (Android client). " +
        "Admin SDK needs a service account key JSON. Use FIREBASE_SERVICE_ACCOUNT or paste the service account JSON here.",
    );
  } else if (evalResult.issue === "not_service_account") {
    console.warn(
      "GOOGLE_APPLICATION_CREDENTIALS inline JSON is not a valid service account key " +
        '(expected type "service_account", private_key, client_email). Skipping inline JSON mode.',
    );
  } else if (evalResult.issue === "parse_error") {
    const e = evalResult.err;
    console.warn(
      "Could not parse GOOGLE_APPLICATION_CREDENTIALS as JSON:",
      e && e.message ? e.message : e,
    );
  }
};

/** Ensures app.options.projectId is set for logs and client libs (cert-only init can leave it unset). */
const firebaseAppOptionsFromServiceAccount = (serviceAccount) => {
  const sa = withNormalizedPrivateKey(serviceAccount);
  const opts = { credential: admin.credential.cert(sa) };
  if (sa.project_id && String(sa.project_id).trim()) {
    opts.projectId = String(sa.project_id).trim();
  }
  return opts;
};

// Initialize Firebase Admin using proper server credentials
// Order: GOOGLE_APPLICATION_CREDENTIALS (inline service account JSON or file path / ADC),
// FIREBASE_SERVICE_ACCOUNT (JSON string), split FIREBASE_* env, serviceAccountKey.json.
try {
  const adcPathRaw = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const adcLooksLikeJson =
    typeof adcPathRaw === "string" && adcPathRaw.trim().startsWith("{");
  const adcPathResolved =
    adcPathRaw && !adcLooksLikeJson
      ? resolveCredentialsPathRelativeToServer(adcPathRaw)
      : "";
  const adcPathExists = adcPathResolved
    ? fs.existsSync(adcPathResolved)
    : false;

  let adcJsonEval = { ok: false };
  if (adcLooksLikeJson && adcPathRaw) {
    adcJsonEval = evaluateAdcCredentialsJsonString(adcPathRaw);
    logAdcInlineJsonProblems(adcJsonEval);
  } else if (adcPathRaw && !adcLooksLikeJson && !adcPathExists) {
    console.warn(
      `GOOGLE_APPLICATION_CREDENTIALS path not found: ${adcPathResolved || adcPathRaw}. Skipping file mode.`,
    );
  }

  const splitServiceAccount = getServiceAccountFromSplitEnv();

  let adcFileEval = { ok: false };
  if (adcPathRaw && !adcLooksLikeJson && adcPathExists) {
    adcFileEval = evaluateAdcCredentialsFile(adcPathResolved);
    logAdcFileProblems(adcPathResolved, adcFileEval);
  }

  const useAdcFile = adcFileEval.ok;

  if (admin.apps.length === 0) {
    if (adcJsonEval.ok && adcJsonEval.serviceAccount) {
      admin.initializeApp(
        firebaseAppOptionsFromServiceAccount(adcJsonEval.serviceAccount),
      );
    } else if (useAdcFile) {
      const fileJson = JSON.parse(fs.readFileSync(adcPathResolved, "utf8"));
      admin.initializeApp(firebaseAppOptionsFromServiceAccount(fileJson));
    } else {
      const envSa = loadServiceAccountFromEnvJson();
      if (envSa.ok && envSa.serviceAccount) {
        admin.initializeApp(
          firebaseAppOptionsFromServiceAccount(envSa.serviceAccount),
        );
      } else if (splitServiceAccount) {
        admin.initializeApp(
          firebaseAppOptionsFromServiceAccount(splitServiceAccount),
        );
      } else {
        let serviceAccount = null;
        for (const name of [
          "serviceAccountKey.json",
          "serviceAccountKeys.json",
        ]) {
          const saPath = path.join(__dirname, name);
          if (fs.existsSync(saPath)) {
            serviceAccount = require(saPath);
            break;
          }
        }
        if (serviceAccount) {
          admin.initializeApp(
            firebaseAppOptionsFromServiceAccount(serviceAccount),
          );
        } else {
          admin.initializeApp();
          console.warn(
            "Firebase Admin initialized without explicit credentials. Set GOOGLE_APPLICATION_CREDENTIALS, FIREBASE_SERVICE_ACCOUNT, FIREBASE_SERVICE_ACCOUNT_BASE64, or add serviceAccountKeys.json beside index.js.",
          );
        }
      }
    }
  }
} catch (err) {
  console.error(
    "Failed to initialize Firebase Admin:",
    err && err.message ? err.message : err,
  );
}

// Firebase + Google Cloud connection status logs
const logFirebaseAndGoogleCloudStatus = async () => {
  const saKeyPath = path.join(__dirname, "serviceAccountKey.json");
  const saKeysPath = path.join(__dirname, "serviceAccountKeys.json");

  const adcPathRaw = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const adcLooksLikeJson =
    typeof adcPathRaw === "string" && adcPathRaw.trim().startsWith("{");
  const adcPathResolved =
    adcPathRaw && !adcLooksLikeJson
      ? resolveCredentialsPathRelativeToServer(adcPathRaw)
      : "";
  const adcPathExists = adcPathResolved
    ? fs.existsSync(adcPathResolved)
    : false;
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  const splitServiceAccount = getServiceAccountFromSplitEnv();

  const adcJsonEvalForLog =
    adcLooksLikeJson && adcPathRaw
      ? evaluateAdcCredentialsJsonString(adcPathRaw)
      : { ok: false };
  const adcFileEvalForLog =
    adcPathRaw && !adcLooksLikeJson && adcPathExists
      ? evaluateAdcCredentialsFile(adcPathResolved)
      : { ok: false };

  const hasLocalSaFile = fs.existsSync(saKeyPath) || fs.existsSync(saKeysPath);

  const credentialSource = adcJsonEvalForLog.ok
    ? "GOOGLE_APPLICATION_CREDENTIALS (inline JSON)"
    : adcFileEvalForLog.ok
      ? "GOOGLE_APPLICATION_CREDENTIALS (file)"
      : process.env.FIREBASE_SERVICE_ACCOUNT_BASE64
        ? "FIREBASE_SERVICE_ACCOUNT_BASE64"
        : process.env.FIREBASE_SERVICE_ACCOUNT
          ? "FIREBASE_SERVICE_ACCOUNT (env JSON)"
          : splitServiceAccount
            ? "FIREBASE_* split env vars"
            : hasLocalSaFile
              ? "serviceAccountKey(s).json (local file)"
              : "default/ADC (unspecified)";

  const appsCount = admin.apps?.length ?? 0;
  const app0 = admin.apps?.[0];
  let projectId = app0?.options?.projectId || "unknown";
  if (
    projectId === "unknown" &&
    adcJsonEvalForLog.ok &&
    adcJsonEvalForLog.serviceAccount?.project_id
  ) {
    projectId = adcJsonEvalForLog.serviceAccount.project_id;
  }
  if (projectId === "unknown" && serviceAccountJson) {
    try {
      const parsed = JSON.parse(serviceAccountJson);
      if (parsed && parsed.project_id) {
        projectId = parsed.project_id;
      }
    } catch (e) {}
  }
  if (projectId === "unknown" && splitServiceAccount?.project_id) {
    projectId = splitServiceAccount.project_id;
  }
  if (projectId === "unknown" && adcFileEvalForLog.ok && adcPathResolved) {
    try {
      const fromFile = JSON.parse(fs.readFileSync(adcPathResolved, "utf8"));
      if (fromFile && fromFile.project_id) {
        projectId = fromFile.project_id;
      }
    } catch (e) {}
  }

  console.log(
    `[firebase] Admin init status: apps=${appsCount}, credentialSource=${credentialSource}, projectId=${projectId}`,
  );

  // Optional live Google Cloud connectivity check
  if (process.env.CHECK_GOOGLE_CLOUD_ON_STARTUP === "true" && appsCount > 0) {
    try {
      await admin.firestore().listCollections();
      console.log("[google-cloud] Firestore connectivity check: OK");
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      const code = e && e.code;
      console.error("[google-cloud] Firestore connectivity check: FAILED", msg);
      if (code === 5 || /NOT_FOUND/i.test(msg)) {
        console.error(
          "[google-cloud] NOT_FOUND usually means no Firestore database exists yet. Firebase Console → Build → Firestore Database → create database. If you only need FCM, set CHECK_GOOGLE_CLOUD_ON_STARTUP=false in .env.",
        );
      }
    }
  } else {
    console.log(
      "[google-cloud] Firestore connectivity check: skipped (set CHECK_GOOGLE_CLOUD_ON_STARTUP=true to enable)",
    );
  }
};

logFirebaseAndGoogleCloudStatus().catch((e) => {
  console.error(
    "[firebase/google-cloud] Status logger failed:",
    e && e.message ? e.message : e,
  );
});

// Enable pre-flight requests. Browsers may reuse a preflight answer for 2 h
// (Chrome's cap): without it every authenticated API call from the web app
// cost two round trips, e.g. fetching a call's token.
app.options("*", cors({ maxAge: 7200 }));

// Configure CORS
app.use(
  cors({
    // Any origin: the mobile apps, WebViews and self-hosted web builds call this
    // API, and it authenticates by Authorization header, never by cookie.
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    credentials: true,
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "Accept",
      "Origin",
      "Cache-Control",
      "Pragma",
    ],
    exposedHeaders: ["Content-Range", "X-Content-Range", "Content-Disposition"],
  }),
);

// Additional headers for CORS
app.use((req, res, next) => {
  const requestOrigin = req.get("Origin");
  if (requestOrigin) {
    res.header("Access-Control-Allow-Origin", requestOrigin);
    res.header("Vary", "Origin");
  }
  res.header("Access-Control-Allow-Methods", "GET,PUT,POST,DELETE,OPTIONS");
  res.header(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Content-Length, X-Requested-With, Accept, Origin, Cache-Control, Pragma",
  );
  res.header("Access-Control-Allow-Credentials", "true");
  if ("OPTIONS" === req.method) {
    res.sendStatus(200);
  } else {
    next();
  }
});

const io = socketIo(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    credentials: true,
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "Accept",
      "Origin",
    ],
  },
  allowEIO3: true,
  transports: ["websocket", "polling"],
  pingTimeout: 60000,
  pingInterval: 25000,
  path: "/socket.io",
  cookie: false,
});

global.io = io;

socketHandler(io);
attachExpressionBridge(io);
initializeSpeechWebSocketServer(httpServer);
startCpuSampler();
attachPeerAdapter(io);

// gzip / brotli for JSON, HTML, JS and CSS responses: feeds, chat lists and
// notifications leave this server 70-90% smaller (to the CDN in front of it,
// or straight to clients that call it directly).
// Left uncompressed: Server-Sent Events (they must flush per event), Range
// requests (a partial body must stay byte-exact) and Drive media passthrough.
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers["x-no-compression"] || req.headers.range) return false;
      if ((req.originalUrl || req.url || "").startsWith("/api/media")) return false;
      if (String(res.getHeader("Content-Type") || "").startsWith("text/event-stream")) return false;
      return compression.filter(req, res);
    },
  }),
);

// Per-request query count / DB time (QUERY_STATS=1), before every route.
app.use(require("./utils/requestStats").requestStatsMiddleware);

// iPhone profile download: works without the database
require("./utils/iosProfile").mountIosProfile(app);

// Setting up middilewares
middilewares(app);

// Hosting platforms (e.g. GoDaddy Node.js Hosting) health-check the site
// root, so it must answer 200 even before the database is reachable.
app.get("/", (req, res) => {
  res.json({ status: "ok", service: "connect-server" });
});

// Public IP this server's outbound connections come from, e.g. for a
// remote database's IP access list.
// Admins only: this is the origin address that Cloudflare hides.
app.get("/egress-ip", isAdminRole, async (req, res) => {
  try {
    const response = await fetch("https://api.ipify.org?format=json");
    res.json(await response.json());
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Shows which environment variables the server actually sees and where each
// came from (host panel vs server/.env). Values are masked; URLs show only
// scheme and host so no credentials are exposed.
app.get("/env-check", isAdminRole, (req, res) => {
  const fs = require("fs");
  const envPath = path.join(__dirname, ".env");
  let fileVars = {};
  let envFile = { path: envPath, exists: fs.existsSync(envPath) };
  if (envFile.exists) {
    try {
      fileVars = require("dotenv").parse(fs.readFileSync(envPath));
      envFile.keyCount = Object.keys(fileVars).length;
    } catch (error) {
      envFile.error = error.message;
    }
  }
  const mask = (value) => {
    if (value === undefined) return null;
    if (value === "") return "(empty)";
    const url = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/?#]*)/i.exec(value);
    if (url) return `${url[1]}://${url[2]}/… (${value.length} chars)`;
    if (value.length <= 6) return `*** (${value.length} chars)`;
    return `${value.slice(0, 3)}*** (${value.length} chars)`;
  };
  // System variables every host sets; hidden to keep the list readable.
  const systemKeys =
    /^(PATH|HOME|PWD|OLDPWD|SHLVL|HOSTNAME|TERM|LANG|LC_.*|USER|LOGNAME|SHELL|TMPDIR|_|NODE_VERSION|YARN_VERSION|npm_.*|PASSENGER_.*|IN_PASSENGER)$/i;
  const keys = new Set([
    ...Object.keys(process.env).filter((key) => !systemKeys.test(key)),
    ...Object.keys(fileVars),
  ]);
  const vars = {};
  for (const key of [...keys].sort()) {
    const value = process.env[key];
    const inFile = Object.prototype.hasOwnProperty.call(fileVars, key);
    vars[key] = {
      set: value !== undefined && value !== "",
      // dotenv never overrides a variable the host already set.
      source:
        value === undefined
          ? "missing"
          : inFile && fileVars[key] === value
            ? ".env file"
            : inFile
              ? "host (overrides .env)"
              : "host",
      value: mask(value),
    };
  }
  res.json({
    nodeEnv: process.env.NODE_ENV || null,
    databaseUrlUsed: mask(process.env.DATABASE_URL),
    databaseUrlVariable: process.env.DB_HOST && process.env.DB_NAME ? "DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD" : "DATABASE_URL",
    envFile,
    vars,
  });
});

// Step-by-step MySQL reachability check (DNS, TCP, query) so a host that
// blocks the database shows which step fails. No credentials are returned.
app.get("/db-diag", isAdminRole, async (req, res) => {
  const net = require("net");
  const withTimeout = (promise, ms) =>
    Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms),
      ),
    ]);
  const step = async (fn, ms = 8000) => {
    const started = Date.now();
    try {
      const result = await withTimeout(fn(), ms);
      return { ok: true, ms: Date.now() - started, result };
    } catch (error) {
      return { ok: false, ms: Date.now() - started, error: error.code || error.message };
    }
  };
  let target = null;
  try {
    const url = new URL(process.env.DATABASE_URL || "");
    target = { host: url.hostname, port: Number(url.port) || 3306, database: url.pathname.slice(1) };
  } catch (_e) {
    /* reported below */
  }
  const report = {
    uriScheme: (process.env.DATABASE_URL || "").split("://")[0] || "missing",
    mysql: isMySQLReady() ? "connected" : "disconnected",
    dnsServers: dns.getServers(),
    target,
  };
  if (target) {
    report.dns = await step(() => dns.promises.lookup(target.host, { family: 4 }));
    report.tcp = await step(
      () =>
        new Promise((resolve, reject) => {
          const socket = net.connect(target.port, target.host, () => {
            socket.destroy();
            resolve("connected");
          });
          socket.on("error", reject);
        }),
    );
    report.query = await step(() => prisma.$queryRaw`SELECT 1 AS ok`.then(() => "ok"));
  }
  res.json(report);
});

const healthReport = (req, res) => {
  const ready = isMySQLReady();
  res.status(ready ? 200 : 503).json({
    ...getMetrics({ io }),
    database: ready ? "connected" : "disconnected",
    mysql: ready ? "connected" : "disconnected",
    personalDriveConfigured: Boolean(require("./services/personalDrive").settings()),
  });
};
app.get("/health", healthReport);
app.get("/api/health", healthReport);

app.get("/api/youtube/cobalt-config", (req, res) => {
  res.json(getCobaltConfig());
});

app.post("/api/youtube/cobalt-url", (req, res) => {
  const expectedSecret = String(
    process.env.COBALT_SYNC_SECRET || process.env.COBALT_API_KEY || "",
  ).trim();
  const incomingSecret = String(
    req.headers["x-cobalt-sync-secret"] ||
      req.headers.authorization ||
      req.body?.secret ||
      "",
  )
    .replace(/^Bearer\s+/i, "")
    .replace(/^Api-Key\s+/i, "")
    .trim();

  if (!expectedSecret) {
    return res.status(503).json({ ok: false, error: "Cobalt sync is not configured" });
  }
  const given = Buffer.from(incomingSecret);
  const expected = Buffer.from(expectedSecret);
  if (given.length !== expected.length || !require("crypto").timingSafeEqual(given, expected)) {
    return res.status(401).json({
      ok: false,
      error: "Invalid cobalt sync secret",
    });
  }

  const url = String(req.body?.url || req.query?.url || "").trim();
  const result = applyCobaltUrl(url, "home-cobalt-sync");
  if (!result.ok) {
    return res.status(400).json({ ok: false, error: result.error });
  }

  if (io) {
    io.emit("youtube-cobalt-url", getCobaltConfig());
  }

  return res.json({ ok: true, ...getCobaltConfig() });
});

// Signed-in clients get the face service URL and the token for its
// expression socket. That token is FACE_SERVICE_SOCKET_TOKEN, never
// FACE_SERVICE_API_KEY: the API key lets its holder register faces for any
// username, so only this server may hold it.
app.get("/api/face-service-config", isAuth, (req, res) => {
  // Expression bridge: clients open their /expressions socket on this server,
  // which forwards frames to the hosted face service (see expressionBridge.js).
  const bridgeOrigin = isExpressionBridgeEnabled() ? publicOriginOf(req) : "";
  if (bridgeOrigin) {
    return res.json({
      url: bridgeOrigin,
      source: "bridge",
      socketToken: issueExpressionToken(req.profile?._id || req.profile?.id),
    });
  }
  const config = getFaceServiceConfig();
  const url = config.url || "http://localhost:5001";
  res.json({
    ...config,
    url,
    source: config.source === "unset" ? "default" : config.source,
    socketToken: String(process.env.FACE_SERVICE_SOCKET_TOKEN || "").trim(),
  });
});

// Public: whether the hosted face service is reachable and accepts this
// server's key. Reports booleans and timing only.
app.get("/api/face-service-status", async (req, res) => {
  const status = await checkFaceApi();
  res.json({
    enabled: status.enabled,
    url: status.url,
    reachable: status.reachable,
    authorized: status.authorized,
    ms: status.ms,
  });
});

app.post("/api/face-service-url", (req, res) => {
  const expectedSecret = String(
    process.env.FACE_SYNC_SECRET || process.env.COBALT_SYNC_SECRET || process.env.COBALT_API_KEY || "",
  ).trim();
  if (!expectedSecret) {
    return res.status(503).json({ ok: false, error: "Face sync is not configured" });
  }
  const incomingSecret = String(
    req.headers["x-face-sync-secret"] || req.headers.authorization || req.body?.secret || "",
  )
    .replace(/^Bearer\s+/i, "")
    .replace(/^Api-Key\s+/i, "")
    .trim();

  if (incomingSecret.length !== expectedSecret.length ||
      !require("crypto").timingSafeEqual(Buffer.from(incomingSecret), Buffer.from(expectedSecret))) {
    return res.status(401).json({ ok: false, error: "Invalid face sync secret" });
  }

  const rawUrl = String(req.body?.url || req.query?.url || "").trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return res.status(400).json({ ok: false, error: "Face service URL must be a valid HTTPS URL" });
  }
  if (parsedUrl.protocol !== "https:") {
    return res.status(400).json({ ok: false, error: "Face service URL must use HTTPS" });
  }
  const result = applyFaceServiceUrl(parsedUrl.toString(), "home-face-sync");
  if (!result.ok) return res.status(400).json({ ok: false, error: result.error });
  return res.json(result);
});

// Expo control (/expo): the home PC publishes its daemon's tunnel URL here,
// the same way as face login. Every request through that tunnel also needs
// the access key kept on the PC, so this URL alone grants nothing.
app.post("/api/expo-control-url", (req, res) => {
  const expectedSecret = String(
    process.env.EXPO_CONTROL_SYNC_SECRET ||
      process.env.FACE_SYNC_SECRET ||
      process.env.COBALT_SYNC_SECRET ||
      process.env.COBALT_API_KEY ||
      "",
  ).trim();
  if (!expectedSecret) {
    return res.status(503).json({ ok: false, error: "Expo control sync is not configured" });
  }
  const incomingSecret = String(
    req.headers["x-expo-sync-secret"] || req.headers.authorization || req.body?.secret || "",
  )
    .replace(/^Bearer\s+/i, "")
    .trim();
  if (incomingSecret.length !== expectedSecret.length ||
      !require("crypto").timingSafeEqual(Buffer.from(incomingSecret), Buffer.from(expectedSecret))) {
    return res.status(401).json({ ok: false, error: "Invalid expo control sync secret" });
  }
  const result = applyExpoControlUrl(req.body?.url, "home-expo-control");
  if (!result.ok) return res.status(400).json(result);
  return res.json(result);
});

// Read-modify-write of the ExpoControlAccess singleton's authorizedUsers list.
const editExpoControlUsers = (change, extra = {}, { create = true } = {}) =>
  prisma.$transaction(async (tx) => {
    const row = await tx.expoControlAccess.findUnique({ where: { singletonKey: "default" } });
    if (!row && !create) return;
    const authorizedUsers = change(jsonArray(row?.authorizedUsers).map(String));
    await tx.expoControlAccess.upsert({
      where: { singletonKey: "default" },
      update: { ...extra, authorizedUsers },
      create: { singletonKey: "default", ...extra, authorizedUsers },
    });
  });

const expoControlAccountId = (req) => String(req.profile?.user?._id || req.profile?.user || "");

// Accounts that saved a working key get it back on every browser/device, so
// the key is pasted once per account instead of once per browser.
app.get("/api/expo-control-config", isAuth, async (req, res) => {
  try {
    const accountId = expoControlAccountId(req);
    const access = await prisma.expoControlAccess.findUnique({ where: { singletonKey: "default" } });
    const authorized = Boolean(
      access?.accessKey && accountId && jsonArray(access.authorizedUsers).some((id) => String(id) === accountId),
    );
    res.set("Cache-Control", "no-store");
    return res.json({
      ...getExpoControlConfig(),
      authorized,
      accessKey: authorized ? access.accessKey : undefined,
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "Could not load Expo control settings" });
  }
});

app.post("/api/expo-control-access", isAuth, async (req, res) => {
  const key = String(req.body?.key || "").trim();
  if (!key || key.length > 256) {
    return res.status(400).json({ ok: false, code: "BAD_KEY", error: "Enter the access key." });
  }
  const { url } = getExpoControlConfig();
  if (!url) {
    return res.status(503).json({ ok: false, code: "PC_OFFLINE", error: "Your PC has not published its Expo control address yet." });
  }
  // Only save keys the PC itself accepts.
  let status;
  try {
    const check = await fetch(`${url}/api/status`, {
      headers: { "X-Expo-Control-Key": key },
      signal: AbortSignal.timeout(15000),
    });
    status = check.status;
  } catch (error) {
    return res.status(503).json({ ok: false, code: "PC_OFFLINE", error: "Could not reach your PC to check the key." });
  }
  if (status === 401) {
    return res.status(400).json({ ok: false, code: "BAD_KEY", error: "That access key didn't work." });
  }
  if (status !== 200) {
    return res.status(503).json({ ok: false, code: "PC_OFFLINE", error: `Your PC answered ${status}; try again.` });
  }
  const accountId = expoControlAccountId(req);
  await editExpoControlUsers((users) => (users.includes(accountId) ? users : [...users, accountId]), { accessKey: key });
  return res.json({ ok: true });
});

app.delete("/api/expo-control-access", isAuth, async (req, res) => {
  const accountId = expoControlAccountId(req);
  await editExpoControlUsers((users) => users.filter((id) => id !== accountId), {}, { create: false });
  return res.json({ ok: true });
});

attachPeerRelayRoute(app, io);
// Ludo, chess and carrom games run on one owner server; the others forward
// actions to it here.
require("./sockets/ludoSocket").attachRelayRoute(app, io);
require("./sockets/chessSocket").attachRelayRoute(app, io);
require("./sockets/carromSocket").attachRelayRoute(app, io);

// One-off import used to copy the database onto a new server (off unless
// DATA_IMPORT_SECRET is set). Mounted before the readiness check so the
// schema push can run on an empty database.
app.use("/api/data-import", require("./Routes/dataImportRoutes"));

// User uploads stored in Google Drive (MEDIA_STORAGE=gdrive). Needs no
// database, so it stays reachable while MySQL is down.
app.use("/api/media", require("./Routes/mediaRoutes"));

app.use("/api", (req, res, next) => {
  if (isMySQLReady()) return next();
  return res.status(503).json({
    ok: false,
    error: "Database unavailable",
    message:
      "MySQL is not connected. Check DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD and that the MySQL server is running.",
  });
});

// setting up routes
routes(app);

app.post("/api/bump", isAuth, sendBump);

// YouTube download service (Node.js ytdl-core)
app.use("/api/yt-download", ytDownloadRoutes);
app.use("/yt-download", ytDownloadRoutes);
app.use(ytDownloadRoutes);

// setup Agora routes
app.use("/api/agora", agoraRoutes);

app.set("io", io);

// Middleware to disable caching for localhost
app.use((req, res, next) => {
  const hostname = req.hostname || req.get("host")?.split(":")[0];
  const isLocalhost =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]";

  if (isLocalhost) {
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    });
  }
  next();
});

app.use(
  express.static(path.join(__dirname, "build"), {
    setHeaders: (res, filePath, stat) => {
      // Safari only offers Settings → Profile Downloaded with this MIME type
      if (filePath && filePath.endsWith(".mobileconfig")) {
        res.setHeader("Content-Type", "application/x-apple-aspen-config");
        res.setHeader(
          "Content-Disposition",
          'inline; filename="connect.mobileconfig"',
        );
      }
      // For static files, check if request is from localhost via the middleware above
      // This will be set by the middleware, so we check if headers are already set
      // If not set, add no-cache headers as a safety measure
      if (!res.get("Cache-Control")) {
        res.set({
          "Cache-Control":
            "no-store, no-cache, must-revalidate, proxy-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        });
      }
    },
  }),
);

// Test FCM to one Android device: GET /fcm?token=...&title=...&body=...
// Or set TEST_FCM_TOKEN in .env and call GET /fcm (no token in URL).

// app.get('*', (req, res) => {
//   const hostname = req.hostname || req.get('host')?.split(':')[0];
//   const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

//   if (isLocalhost) {
//     res.set({
//       'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
//       'Pragma': 'no-cache',
//       'Expires': '0'
//     });
//   }

//   // res.sendFile(path.join(__dirname, 'build', 'index.html'));
//   return res.json({ message: 'working fine' });
// });

app.get("/fcm", isAdminRole, async (req, res) => {
  const token =
    (req.query.token && String(req.query.token).trim()) ||
    (process.env.TEST_FCM_TOKEN || "").trim();
  if (!token) {
    return res.status(400).json({
      ok: false,
      pushStatus: "missing_token",
      error:
        "Missing push token. Pass ?token=... (FCM registration token or ExponentPushToken[...]) or set TEST_FCM_TOKEN in .env.",
    });
  }

  const title = (req.query.title && String(req.query.title)) || "Test";
  const body = (req.query.body && String(req.query.body)) || "Working 🎉";

  try {
    const { sendPushToTokens } = require("./utils/pushNotifications");
    const result = await sendPushToTokens([token], {
      title,
      body,
      data: { type: "test" },
      channelId: String(req.query.channelId || "default"),
    });
    return res.status(200).json({
      ok: true,
      pushStatus: "sent",
      ...result,
      title,
      body,
      sentAt: new Date().toISOString(),
    });
  } catch (err) {
    const code = err && err.code;
    const message = err && err.message ? err.message : String(err);
    const errorInfo = err && err.errorInfo ? err.errorInfo : undefined;
    console.error("[fcm] /fcm test send failed:", code, message);
    return res.status(502).json({
      ok: false,
      pushStatus: "failed",
      error: message,
      code: code || undefined,
      ...(errorInfo ? { errorInfo } : {}),
    });
  }
});

// app.get('/', async (req, res) => {
//   return res.json({ message: 'workign fine' });
// })

// Root route should serve index.html

// After every route: JSON 404s for the API, and one error handler.
const { apiNotFound, errorHandler } = require("./middlewares/errorHandler");
app.use("/api", apiNotFound);
app.use(errorHandler);

const runWorkers = () =>
  process.env.RUN_WORKERS !== "0" &&
  process.env.RUN_WORKERS !== "false" &&
  process.env.DISABLE_WORKERS !== "1" &&
  process.env.DISABLE_WORKERS !== "true";

connectMySQL().then((ready) => {
  if (!ready) {
    console.error(
      "MySQL connection failed — server is running without database-backed API routes",
    );
    return;
  }
  if (runWorkers()) {
    startUnseenMessageReminderWorker();
    startDailyPromptWorker();
    // Every profile has the official account as a connect.
    startOfficialConnectWorker();
    startFitnessReminderWorker();
    startTaskReminderWorker();
    startAiAutoPostWorker();
    startAiStudioWorker();
    // Replaces Mongo's TTL indexes (recovery chat retention, yt-download progress).
    startDbCleanupWorker();
    // Wipes expired secure-message content and deletes their attachments.
    startSecureMessageWorker();
  } else {
    console.log("Background workers skipped on this instance");
  }
});

// A rejected promise in a socket or timer handler (for example a query
// issued while MySQL is still connecting) must not take the whole API
// process down with every connected socket. Log it instead.
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
// The same for an exception thrown in a socket, timer or stream callback. When
// the server never got to listen (port in use), exit so the host restarts it.
process.on("uncaughtException", (error) => {
  console.error("[uncaughtException]", error);
  if (!httpServer.listening) process.exit(1);
});

// On a deploy or restart: stop accepting connections, let running requests
// finish and close the database pool. Clients reconnect their sockets.
let shuttingDown = false;
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  setTimeout(() => process.exit(0), 10000).unref();
  // Also closes httpServer once its connections are done.
  io.close(() => {
    prisma
      .$disconnect()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
  httpServer.closeIdleConnections?.();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

httpServer.listen(PORT, "0.0.0.0", () => {
  const { isCursorConfigured } = require("./utils/cursorAgentClient");
  console.log(`Server is running on port ${PORT}`);
  console.log(
    `Cursor Cloud Agents: ${isCursorConfigured() ? "key loaded from server/.env" : "CURSOR_API_KEY missing"}`,
  );
  if (typeof process.send === "function") {
    process.send("ready");
  }
});
