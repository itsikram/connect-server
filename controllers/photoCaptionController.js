const axios = require('axios')
const images = require('../utils/imageVariants')
const { loadImageFromDrive } = require('../utils/driveImages')
const { isCloudinaryUrl, readGallery } = require('../utils/postInput')
const { completeWithPhotos } = require('./aiCompleteController')
const { MAX_PHOTOS, buildCaptionRequest, readCaption, readStoredPicture } = require('../utils/photoCaption')

const PHOTO_SIDE = 1024
const STORED_WIDTH = 960
const AI_TIMEOUT_MS = 45 * 1000

/**
 * The picture behind an address. Only this app's own storage is ever read, so
 * the server cannot be made to open other addresses.
 */
const loadStoredPhoto = async (url) => {
    const stored = readStoredPicture(url)
    if (stored) {
        const { account, fileId } = stored
        const picture = await images.getImage(account, fileId, STORED_WIDTH, () => loadImageFromDrive(account, fileId))
        return picture?.buffer || null
    }
    if (isCloudinaryUrl(url)) {
        const { data } = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 15000,
            maxRedirects: 0,
            maxContentLength: images.MAX_SOURCE_BYTES,
        })
        return Buffer.from(data)
    }
    return null
}

const readPhotos = async (files, urls) => {
    const found = await Promise.all([
        ...files.map((file) => file.buffer),
        ...urls.map((url) =>
            loadStoredPhoto(url).catch((error) => {
                console.warn('[caption] could not open a photo:', error?.message || error)
                return null
            }),
        ),
    ])
    const small = await Promise.all(found.filter(Boolean).map((buffer) => images.shrinkForAi(buffer, PHOTO_SIDE)))
    return small.filter(Boolean)
}

/**
 * POST /api/ai-chat/photo-caption
 * `photos` (files) and/or `urls` (addresses of photos already uploaded here),
 * with optional `draft`, `feeling`, `location` and `language` ("eng" | "bn").
 * Answers { caption, photos } or an error with a message to show.
 */
exports.captionPhotos = async (req, res) => {
    const draft = typeof req.body?.draft === 'string' ? req.body.draft : ''
    const files = Array.isArray(req.files) ? req.files : []
    const urls = readGallery(req.body?.urls)
    if (!urls) return res.status(400).json({ message: 'Invalid photo address.' })
    if (!files.length && !urls.length) return res.status(400).json({ message: 'Add a photo first.' })

    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), AI_TIMEOUT_MS)
    const onClose = () => {
        if (!res.writableEnded) abort.abort()
    }
    res.on('close', onClose)
    try {
        const room = Math.max(0, MAX_PHOTOS - files.length)
        const photos = await readPhotos(files.slice(0, MAX_PHOTOS), urls.slice(0, room))
        if (!photos.length) {
            return res.status(422).json({ message: 'We could not read this photo. Try another one.' })
        }
        const { system, text } = buildCaptionRequest({
            draft,
            feeling: req.body?.feeling,
            location: req.body?.location,
            language: req.body?.language,
            photoCount: photos.length,
        })
        const grid = await images.gridForAi(photos)
        const answer = await completeWithPhotos({ system, text, photos: grid ? [grid] : photos, signal: abort.signal })
        const caption = readCaption(answer.text, draft)
        if (!caption) throw new Error('The AI returned an empty caption')
        return res.status(200).json({ caption, photos: photos.length })
    } catch (error) {
        const status = Number(error?.status || error?.response?.status)
        console.error('[caption] failed', { status, error: String(error?.message || error).slice(0, 200) })
        if (res.headersSent || res.destroyed) return undefined
        // The AI's own wording (accounts, billing, model names) is not for users.
        return status === 429
            ? res.status(429).json({ message: 'AI is busy right now. Try again in a minute.' })
            : res.status(502).json({ message: 'AI could not write a caption right now. Try again later.' })
    } finally {
        clearTimeout(timer)
        res.off('close', onClose)
    }
}
