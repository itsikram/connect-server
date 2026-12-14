const Router = require('express').Router()
const { getDriveFileStream, getDriveFileMeta, getDriveStorageStatus, isDriveStorageEnabled } = require('../utils/googleDrive')
const images = require('../utils/imageVariants')
const { createAudioOnlyHandler } = require('../utils/audioOnly')

// Streams files stored in Google Drive. Public like Cloudinary URLs were:
// the Drive file id is unguessable and only files this app created are reachable.
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']

const FOREVER = 'public, max-age=31536000, immutable'
const RETRY_DELAYS_MS = [300, 900]

// Newer Drive clients return a fetch Headers object instead of a plain object
const headerReader = (upstream) => {
    const headers = upstream.headers || {}
    return (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name])
}

// Drive answers 403/429 (or 5xx) for a moment when many files are opened at
// once, e.g. a feed full of new pictures. Wait briefly instead of failing.
const isThrottled = (status) => status === 403 || status === 429
const openDriveFile = async (account, fileId, range) => {
    for (let attempt = 0; ; attempt += 1) {
        const last = attempt >= RETRY_DELAYS_MS.length
        try {
            const upstream = await getDriveFileStream(account, fileId, range)
            if (!upstream || !isThrottled(upstream.status) || last) return upstream
            upstream.data.resume()
        } catch (error) {
            const status = Number(error?.response?.status || error?.status || error?.code)
            if (last || !(status >= 500 && status < 600)) throw error
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
    }
}

// Never let the CDN keep a failure: it would show a broken picture long after
// Drive answers again.
const sendFailure = (res, status) => {
    if (res.headersSent) return undefined
    res.setHeader('Cache-Control', 'no-store')
    return res.status(status).end()
}
const failureStatus = (status) => (status === 416 ? 416 : isThrottled(status) ? 503 : 404)

const driveFailure = (status) => Object.assign(new Error(`Google Drive answered ${status}`), { driveStatus: status })

// Downloads a picture from Drive into memory, or returns null when the file is
// not a picture we resize (or is too big to hold)
const loadImageFromDrive = async (account, fileId) => {
    const upstream = await openDriveFile(account, fileId)
    if (!upstream) throw driveFailure(404)
    if (upstream.status >= 400) {
        upstream.data.resume()
        throw driveFailure(upstream.status)
    }
    const header = headerReader(upstream)
    const mimeType = String(header('content-type') || '').split(';')[0].trim()
    if (!images.isResizable(mimeType) || Number(header('content-length') || 0) > images.MAX_SOURCE_BYTES) {
        upstream.data.destroy()
        return null
    }
    const chunks = []
    let size = 0
    for await (const chunk of upstream.data) {
        size += chunk.length
        if (size > images.MAX_SOURCE_BYTES) return null
        chunks.push(chunk)
    }
    return { mimeType, buffer: Buffer.concat(chunks) }
}

const sendImage = (res, { mimeType, buffer }, cacheControl = FOREVER) => {
    res.set({ 'Content-Type': mimeType, 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' })
    return res.status(200).send(buffer) // also answers If-None-Match with 304
}

// `?audio=1`: the same file without its picture, for the Media player's audio mode
const serveAudioOnly = createAudioOnlyHandler({ getStream: getDriveFileStream })

const serveMedia = async (req, res) => {
    const { account, fileId } = req.params
    if (!/^[a-z0-9_-]{10,}$/i.test(fileId)) return res.status(404).end()
    if (req.query.audio === '1') return serveAudioOnly(req, res)
    // ?w=640: a small WebP copy for pictures, ignored for everything else
    const width = images.pickWidth(req.query.w)

    try {
        if (req.method === 'HEAD') {
            const meta = await getDriveFileMeta(account, fileId)
            if (!meta) return res.status(404).end()
            res.set({
                'Content-Type': meta.mimeType || 'application/octet-stream',
                // A resized copy has another length, only known once it is made
                ...(width && images.isResizable(meta.mimeType) ? {} : { 'Content-Length': meta.size }),
                'Accept-Ranges': 'bytes',
                'Cache-Control': FOREVER,
            })
            return res.status(200).end()
        }

        let cacheControl = FOREVER
        if (!req.headers.range) {
            if (width) {
                const image = await images.getImage(account, fileId, width, () => loadImageFromDrive(account, fileId))
                // An original sent in place of a copy must not be kept for a year under the copy's address
                if (image?.busy) cacheControl = 'public, max-age=60'
                else if (image) return sendImage(res, image, images.isAvailable() ? FOREVER : 'public, max-age=3600')
            } else {
                const kept = await images.readCached(account, fileId, 'original')
                if (kept) return sendImage(res, kept)
            }
        }

        const upstream = await openDriveFile(account, fileId, req.headers.range)
        if (!upstream) return sendFailure(res, 404)
        if (upstream.status >= 400) {
            upstream.data.resume()
            return sendFailure(res, failureStatus(upstream.status))
        }

        const readHeader = headerReader(upstream)
        for (const header of PASS_HEADERS) {
            const value = readHeader(header)
            if (value) res.setHeader(header, value)
        }
        if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes')
        res.setHeader('Cache-Control', cacheControl)
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.status(upstream.status)

        req.on('close', () => upstream.data.destroy())
        upstream.data.on('error', (error) => {
            console.error('[media] stream failed', { account, fileId, error: error?.message || error })
            res.destroy(error)
        })
        upstream.data.pipe(res)
    } catch (error) {
        const status = error?.driveStatus
            ? failureStatus(error.driveStatus)
            : error?.code === 404 || error?.response?.status === 404 ? 404 : 502
        if (status !== 404) console.error('[media] fetch failed', { account, fileId, error: error?.message || error })
        sendFailure(res, status)
    }
}

// Quick public health check for the Drive setup (full details are on the admin page)
Router.get('/status', async (req, res) => {
    try {
        const accounts = (await getDriveStorageStatus()).map(({ name, enabled, pool, free, error }) => ({
            name,
            enabled,
            pool,
            ...(error ? { error } : { freeGB: free === Number.MAX_SAFE_INTEGER ? 'unlimited' : +(free / 1024 ** 3).toFixed(2) }),
        }))
        res.set('Cache-Control', 'no-store')
        res.json({ enabled: await isDriveStorageEnabled(), accounts })
    } catch (error) {
        res.status(500).json({ error: error?.message || 'Status check failed' })
    }
})

Router.get('/:account/:fileId/:name?', serveMedia)
Router.head('/:account/:fileId/:name?', serveMedia)

module.exports = Router
