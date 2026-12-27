const Router = require('express').Router()
const { getDriveFileStream, getDriveFileMeta, isDriveStorageEnabled } = require('../utils/googleDrive')
const { isRunnable, isDrawing } = require('../utils/mediaStorage')
const { headerReader, isThrottled, openDriveFile, loadImageFromDrive } = require('../utils/driveImages')
const images = require('../utils/imageVariants')
const { createAudioOnlyHandler } = require('../utils/audioOnly')

// Streams files stored in Google Drive. Public like Cloudinary URLs were:
// the Drive file id is unguessable and only files this app created are reachable.
const PASS_HEADERS = ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']

const FOREVER = 'public, max-age=31536000, immutable'
// Never let the CDN keep a failure: it would show a broken picture long after
// Drive answers again.
const sendFailure = (res, status) => {
    if (res.headersSent) return undefined
    res.setHeader('Cache-Control', 'no-store')
    return res.status(status).end()
}
const failureStatus = (status) => (status === 416 ? 416 : isThrottled(status) ? 503 : 404)

/**
 * The file's type, for every answer that names one. A web page or script (older
 * uploads can be one) would run on this app's address as the person who opens
 * it, so those are only downloaded. A drawing keeps its type: a picture on a
 * page needs it, and scripts in it do not run there.
 */
const setType = (res, value) => {
    const type = String(value || 'application/octet-stream')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (!isRunnable(type)) return res.setHeader('Content-Type', type)
    res.setHeader('Content-Type', isDrawing(type) ? 'image/svg+xml' : 'application/octet-stream')
    res.setHeader('Content-Disposition', 'attachment')
    return res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
}

const sendImage = (res, { mimeType, buffer }, cacheControl = FOREVER) => {
    setType(res, mimeType)
    res.setHeader('Cache-Control', cacheControl)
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
            setType(res, meta.mimeType)
            res.set({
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
        setType(res, readHeader('content-type'))
        for (const header of PASS_HEADERS) {
            const value = readHeader(header)
            if (value) res.setHeader(header, value)
        }
        if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes')
        res.setHeader('Cache-Control', cacheControl)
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

// Quick public health check. The accounts, their free space and errors are on
// the admin page only.
Router.get('/status', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store')
        res.json({ enabled: await isDriveStorageEnabled() })
    } catch (error) {
        console.error('[media] status check failed', error?.message || error)
        res.status(500).json({ error: 'Status check failed' })
    }
})

Router.get('/:account/:fileId/:name?', serveMedia)
Router.head('/:account/:fileId/:name?', serveMedia)

module.exports = Router
