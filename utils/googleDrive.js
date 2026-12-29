const fs = require('fs')
const { Readable } = require('stream')
const { drive: createDrive, auth: driveAuth } = require('@googleapis/drive')

const { getEffectiveDriveConfig } = require('./driveSettingsStore')
const { requestOrigin } = require('./requestOrigin')
const { isCloudinaryUrl } = require('./postInput')
const { forgetImage } = require('./imageVariants')

// User uploads can be stored across several Google Drive accounts. Each
// account is a personal Google account that granted this app the
// `drive.file` scope. Files are served back through
// /api/media/:account/:fileId so clients get a normal URL.
//
// Accounts, the OAuth client and the on/off switch are managed from the
// admin panel (utils/driveSettingsStore.js). The env variables below still
// work as defaults:
// GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET: OAuth client
// GDRIVE_ACCOUNTS: comma separated "name:refreshToken" pairs
// GDRIVE_FOLDER_NAME: folder created in each account (default connect-uploads)
// MEDIA_STORAGE=gdrive switches user uploads from Cloudinary to Drive
//
// Accounts belong to a pool: "media" (user uploads, admin → Google Drive) or
// "admin" (APKs and admin assets, admin → Settings → Admin Drive). Admin files
// go to the media pool until an admin account is connected.

const FOLDER_NAME = process.env.GDRIVE_FOLDER_NAME || 'connect-uploads'
const ADMIN_FOLDER_NAME = process.env.GDRIVE_ADMIN_FOLDER_NAME || 'connect-app-files'
const QUOTA_TTL_MS = 5 * 60 * 1000

// Drive clients by client id + account + token, kept across settings reloads
// so folder ids and quota stay cached for unchanged accounts
const clients = new Map()

const createOAuthClient = (clientId, clientSecret, redirectUri) =>
    new driveAuth.OAuth2(clientId, clientSecret, redirectUri)

const getAccounts = async () => {
    const config = await getEffectiveDriveConfig()
    if (!config.clientId || !config.clientSecret) return []
    return config.accounts.map(({ name, refreshToken, enabled, email, source, pool = 'media' }) => {
        const key = `${config.clientId}|${name}|${refreshToken}`
        let account = clients.get(key)
        if (!account) {
            const client = createOAuthClient(config.clientId, config.clientSecret)
            client.setCredentials({ refresh_token: refreshToken })
            account = {
                name,
                auth: client,
                drive: createDrive({ version: 'v3', auth: client }),
                folderId: null,
                quota: null,
                quotaCheckedAt: 0,
                full: false,
            }
            clients.set(key, account)
        }
        // A folder id belongs to the pool's folder; forget it if the pool changed
        if (account.pool && account.pool !== pool) account.folderId = null
        return Object.assign(account, { enabled, email, source, pool })
    })
}

// User uploads: the admin's Drive/Cloudinary switch and an enabled media account
const isDriveStorageEnabled = async () => {
    const config = await getEffectiveDriveConfig()
    return config.enabled && Boolean(config.clientId && config.clientSecret) && config.accounts.some((a) => a.enabled && (a.pool || 'media') === 'media')
}

// An enabled admin-pool account exists, so app files and admin assets go there
const isAdminDriveConnected = async () => {
    const config = await getEffectiveDriveConfig()
    return Boolean(config.clientId && config.clientSecret) && config.accounts.some((a) => a.enabled && a.pool === 'admin')
}

// The pool an upload really uses: "admin" only once an admin account is enabled
const resolvePool = async (pool) => (pool === 'admin' && await isAdminDriveConnected() ? 'admin' : 'media')

// Disabled accounts still serve and delete their existing files
const getAccount = async (name) => (await getAccounts()).find((account) => account.name === name) || null

const refreshQuota = async (account) => {
    if (account.quota && Date.now() - account.quotaCheckedAt < QUOTA_TTL_MS) return account.quota
    const { data } = await account.drive.about.get({ fields: 'storageQuota' })
    const limit = Number(data.storageQuota?.limit || 0)
    const usage = Number(data.storageQuota?.usage || 0)
    // No limit means unlimited storage (some Workspace plans)
    account.quota = { limit, usage, free: limit ? limit - usage : Number.MAX_SAFE_INTEGER }
    account.quotaCheckedAt = Date.now()
    account.full = false
    return account.quota
}

const ensureFolder = async (account) => {
    if (account.folderId) return account.folderId
    const escaped = (account.pool === 'admin' ? ADMIN_FOLDER_NAME : FOLDER_NAME).replace(/'/g, "\\'")
    const { data } = await account.drive.files.list({
        q: `name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'files(id)',
        spaces: 'drive',
        pageSize: 1,
    })
    if (data.files?.length) {
        account.folderId = data.files[0].id
        return account.folderId
    }
    const created = await account.drive.files.create({
        requestBody: { name: account.pool === 'admin' ? ADMIN_FOLDER_NAME : FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' },
        fields: 'id',
    })
    account.folderId = created.data.id
    return account.folderId
}

// Short reason Google gave for a failure, e.g. "invalid_grant: Token has been expired or revoked."
const getGoogleErrorReason = (error) => {
    const data = error?.response?.data
    if (data && typeof data.error === 'string') {
        return data.error_description ? `${data.error}: ${data.error_description}` : data.error
    }
    return data?.error?.message || error?.message || String(error)
}

// Accounts with the most free space first, skipping ones that cannot hold the file.
// `failures` lists accounts whose quota could not be read (bad credentials, network).
const pickAccounts = async (size, pool = 'media') => {
    const usePool = await resolvePool(pool)
    const accounts = (await getAccounts()).filter((account) => account.enabled && account.pool === usePool)
    const failures = []
    const ranked = await Promise.all(accounts.map(async (account) => {
        try {
            const quota = await refreshQuota(account)
            return { account, free: quota.free }
        } catch (error) {
            const reason = getGoogleErrorReason(error)
            console.error('[gdrive] quota check failed', { account: account.name, error: reason })
            failures.push({ account: account.name, reason })
            return { account, free: -1 }
        }
    }))
    const candidates = ranked
        .filter(({ account, free }) => !account.full && free > size)
        .sort((a, b) => b.free - a.free)
        .map(({ account }) => account)
    return { candidates, failures }
}

const isQuotaError = (error) => {
    const reasons = (error?.errors || error?.response?.data?.error?.errors || []).map((e) => e.reason)
    return reasons.includes('storageQuotaExceeded') || /storage quota/i.test(String(error?.message || ''))
}

// Pass `buffer`, or `filePath` + `size` for large files (APKs) kept on disk
// `pool: 'admin'` stores it in the admin Drive (APKs, admin assets)
// `owner`: profile id of the uploader ('admin' for the site's own files), kept
// with the file so that nobody else's row can have it deleted
const ownerProperties = (owner) => (owner ? { appProperties: { owner: String(owner) } } : {})

const uploadToDrive = async ({ buffer, filePath, size = buffer?.length, mimeType, name, pool = 'media', owner = null }) => {
    const { candidates, failures } = await pickAccounts(size, pool)
    if (!candidates.length) {
        // Only call it full when every account answered; otherwise Google rejected us
        const unreachable = failures.length > 0
        const error = new Error(unreachable
            ? `Google Drive unavailable: ${failures.map((f) => `${f.account} (${f.reason})`).join(', ')}`
            : 'No Google Drive account has enough free space for this upload')
        error.code = unreachable ? 'MEDIA_STORAGE_UNAVAILABLE' : 'MEDIA_STORAGE_FULL'
        error.failures = failures
        throw error
    }

    let lastError
    for (const account of candidates) {
        try {
            const folderId = await ensureFolder(account)
            const { data } = await account.drive.files.create({
                requestBody: { name, parents: [folderId], ...ownerProperties(owner) },
                media: { mimeType, body: buffer ? Readable.from(buffer) : fs.createReadStream(filePath) },
                fields: 'id,name,mimeType,size',
            })
            if (account.quota) {
                account.quota.usage += size
                account.quota.free -= size
            }
            return { account: account.name, fileId: data.id, name: data.name, mimeType: data.mimeType, size: Number(data.size || size) }
        } catch (error) {
            lastError = error
            if (isQuotaError(error)) {
                account.full = true
                continue
            }
            throw error
        }
    }
    throw lastError
}

// Starts a resumable upload the browser sends straight to Google, so big
// files (APKs) skip our proxy's body size and response time limits. Google
// only allows the browser's PUT when the session names the page's Origin.
const createResumableUpload = async ({ name, mimeType, size, origin, pool = 'media', owner = null }) => {
    const { candidates, failures } = await pickAccounts(size, pool)
    const account = candidates[0]
    if (!account) {
        const error = new Error(failures.length
            ? `Google Drive unavailable: ${failures.map((f) => `${f.account} (${f.reason})`).join(', ')}`
            : 'No Google Drive account has enough free space for this upload')
        error.code = failures.length ? 'MEDIA_STORAGE_UNAVAILABLE' : 'MEDIA_STORAGE_FULL'
        throw error
    }
    const folderId = await ensureFolder(account)
    const { token } = await account.auth.getAccessToken()
    const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': mimeType,
            'X-Upload-Content-Length': String(size),
            ...(origin ? { Origin: origin } : {}),
        },
        body: JSON.stringify({ name, parents: [folderId], ...ownerProperties(owner) }),
    })
    const uploadUrl = response.headers.get('location')
    if (!response.ok || !uploadUrl) {
        const detail = await response.text().catch(() => '')
        throw new Error(`Google Drive refused the upload (HTTP ${response.status}) ${detail.slice(0, 200)}`.trim())
    }
    account.quotaCheckedAt = 0
    return { account: account.name, uploadUrl }
}

// Returns the Drive response stream for a file, honouring an optional Range header
const getDriveFileStream = async (accountName, fileId, range) => {
    const account = await getAccount(accountName)
    if (!account) return null
    return account.drive.files.get(
        { fileId, alt: 'media' },
        { responseType: 'stream', headers: range ? { Range: range } : {}, validateStatus: (status) => status < 500 },
    )
}

const getDriveFileMeta = async (accountName, fileId) => {
    const account = await getAccount(accountName)
    if (!account) return null
    const { data } = await account.drive.files.get({ fileId, fields: 'id,name,mimeType,size' })
    return data
}

/** Who uploaded a file, or null for one stored before owners were recorded. */
const getDriveFileOwner = async (accountName, fileId) => {
    const account = await getAccount(accountName)
    if (!account) return null
    try {
        const { data } = await account.drive.files.get({ fileId, fields: 'id,appProperties' })
        return data?.appProperties?.owner || null
    } catch (error) {
        if (error?.code === 404 || error?.response?.status === 404) return null
        throw error
    }
}

const deleteFromDrive = async (accountName, fileId) => {
    // Our own copies go first, whatever Drive answers
    await forgetImage(accountName, fileId)
    const account = await getAccount(accountName)
    if (!account) return { result: 'unknown account' }
    try {
        await account.drive.files.delete({ fileId })
        account.quotaCheckedAt = 0
        return { result: 'ok' }
    } catch (error) {
        if (error?.code === 404 || error?.response?.status === 404) return { result: 'not found' }
        throw error
    }
}

// Matches URLs produced by buildMediaUrl on any host. Only the path counts: the
// same words after a "?" or "#" belong to somebody else's page.
const MEDIA_PATH_RE = /\/api\/media\/([a-z0-9_-]{1,64})\/([a-z0-9_-]{10,128})(?:\/([^/]*))?(?:\/|$)/i

const mediaPathOf = (value) => {
    if (typeof value !== 'string' || !value.includes('/api/media/')) return null
    try {
        return new URL(value, 'http://this.server').pathname.match(MEDIA_PATH_RE)
    } catch (_) {
        return null
    }
}

const parseDriveMediaUrl = (value) => {
    const match = mediaPathOf(value)
    return match ? { account: match[1], fileId: match[2] } : null
}

// The public address this server was last reached at, for background jobs
// (YouTube downloads, AI posts, the Cloudinary move) that have no request.
let lastRequestBase = ''

// Never the client-sent X-Forwarded-Host: a forged one used to be saved here
// and then written into every later background job's media links.
const baseFromRequest = (req) => requestOrigin(req)

/**
 * Base URL for /api/media links. `source` is a request, a base URL string, or
 * null. Order: admin setting / MEDIA_PUBLIC_BASE_URL, then PUBLIC_SERVER_URL,
 * then the given request or URL, then the last address this server was reached at.
 */
const resolveMediaBase = async (source = null) => {
    const { publicBaseUrl } = await getEffectiveDriveConfig()
    let given = ''
    if (source && typeof source === 'object' && typeof source.get === 'function') {
        given = baseFromRequest(source)
        if (given) lastRequestBase = given
    } else if (typeof source === 'string') {
        given = source
    }
    const base = String(publicBaseUrl || process.env.PUBLIC_SERVER_URL || given || lastRequestBase || '').replace(/\/+$/, '')
    if (!base) throw new Error('Set the Drive public base URL (admin) or MEDIA_PUBLIC_BASE_URL to build media links')
    return base
}

const mediaUrlFor = (base, { account, fileId, name }) => {
    const safeName = encodeURIComponent(String(name || 'file').replace(/[\\/]/g, '_'))
    return `${String(base).replace(/\/+$/, '')}/api/media/${account}/${fileId}/${safeName}`
}

// `source`: the request, a base URL string, or null for background jobs
const buildMediaUrl = async (source, stored) => mediaUrlFor(await resolveMediaBase(source), stored)

/**
 * The address to store for a picture or video a client sent, or null when it is
 * not a file of this app: everybody who sees the post opens it, and so does the
 * server for the AI and for thumbnails. The clients only ever send what the
 * upload answered. A file of ours under another host name gets our own address,
 * so nobody can put their website in front of "/api/media/...".
 */
const ownMediaUrl = async (value, req) => {
    if (isCloudinaryUrl(value)) {
        // Anybody can open an account at Cloudinary: only what lies in ours
        const cloud = process.env.CLOUDINARY_CLOUD_NAME
        const { hostname, pathname } = new URL(value)
        return cloud && (pathname.startsWith(`/${cloud}/`) || hostname === `${cloud}.res.cloudinary.com`) ? value : null
    }
    const match = mediaPathOf(value)
    if (!match) return null
    const base = await resolveMediaBase(req)
    return `${base}/api/media/${match[1]}/${match[2]}/${(match[3] || 'file').replace(/[^\w.%-]/g, '_')}`
}

// Files this app created whose name contains `text`, across all accounts
const listAppFiles = async (text) => {
    const escaped = String(text).replace(/'/g, "\\'")
    const files = []
    for (const account of await getAccounts()) {
        let pageToken
        do {
            const { data } = await account.drive.files.list({
                q: `name contains '${escaped}' and trashed = false`,
                fields: 'nextPageToken, files(id,name,createdTime)',
                spaces: 'drive',
                pageSize: 1000,
                pageToken,
            })
            for (const file of data.files || []) files.push({ account: account.name, fileId: file.id, name: file.name, createdTime: file.createdTime })
            pageToken = data.nextPageToken
        } while (pageToken)
    }
    return files
}

const getDriveStorageStatus = async () => Promise.all((await getAccounts()).map(async (account) => {
    try {
        const quota = await refreshQuota(account)
        return { name: account.name, email: account.email, enabled: account.enabled, source: account.source, pool: account.pool, ...quota }
    } catch (error) {
        return { name: account.name, email: account.email, enabled: account.enabled, source: account.source, pool: account.pool, error: getGoogleErrorReason(error) }
    }
}))

module.exports = {
    createOAuthClient,
    createDrive,
    getGoogleErrorReason,
    isDriveStorageEnabled,
    isAdminDriveConnected,
    uploadToDrive,
    createResumableUpload,
    getDriveFileStream,
    getDriveFileMeta,
    getDriveFileOwner,
    deleteFromDrive,
    parseDriveMediaUrl,
    ownMediaUrl,
    buildMediaUrl,
    resolveMediaBase,
    mediaUrlFor,
    listAppFiles,
    getDriveStorageStatus,
}
