const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

// Small WebP copies of images stored in Google Drive, plus a disk cache.
//
// Without this every picture the CDN has not kept is downloaded from Drive
// again (1-2 s) at its full upload size, even for a 40 px avatar.
// /api/media/<account>/<file>/<name>?w=640 answers with a copy at most 640 px
// wide, made once and then read from disk.
//
// The cache only ever holds copies: deleting the folder is always safe, and a
// new container simply starts with an empty one.

// sharp is optional: without it (a host with no prebuilt binary) images are
// served at their original size, exactly as before.
let sharp = null
try {
    sharp = require('sharp')
    // The API runs on the same CPU: one thread per image, no libvips cache
    sharp.concurrency(1)
    sharp.cache(false)
} catch (error) {
    console.warn('[images] sharp is not available, serving original sizes:', error?.message || error)
}

// Any requested width is rounded up to one of these, so a picture has a
// handful of copies (and CDN entries), not one per screen size.
const WIDTHS = [96, 192, 384, 640, 960, 1280, 1920]

// The size a phone's feed asks for: the first thing people see of a new post
const FEED_WIDTH = 960

const CACHE_DIR = process.env.IMAGE_CACHE_DIR || path.join(os.tmpdir(), 'connect-image-cache')
const MAX_CACHE_BYTES = (Number(process.env.IMAGE_CACHE_MAX_MB) || 400) * 1024 * 1024
const MAX_SOURCE_BYTES = 30 * 1024 * 1024
const MAX_INPUT_PIXELS = 120 * 1000 * 1000
const MAX_RESIZING = 2
// Originals in memory at once: the server is one small process, and a feed of
// new photos can ask for dozens of 5 MB files together
const MAX_ORIGINALS = 6
const MAX_WAITING = 60

// SVG is left out on purpose (never rasterise user SVG), as is anything that
// is not a still picture.
const RESIZABLE = /^image\/(jpeg|jpg|pjpeg|png|webp|avif|tiff|heic|heif|gif)$/i
// Formats every client can show as they are
const WEB_SAFE = /^image\/(jpeg|jpg|png|webp|gif)$/i

const isResizable = (mimeType) => RESIZABLE.test(String(mimeType || '').split(';')[0].trim())

const pickWidth = (value) => {
    const wanted = Math.round(Number(Array.isArray(value) ? value[0] : value))
    if (!Number.isFinite(wanted) || wanted <= 0) return null
    return WIDTHS.find((width) => width >= wanted) || WIDTHS[WIDTHS.length - 1]
}

// ---------------------------------------------------------------- disk cache
// One file per entry: "<hash of account/file>.<variant>", holding a line with
// the content type followed by the bytes.

const entryPrefix = (account, fileId) =>
    crypto.createHash('sha256').update(`${account}/${fileId}`).digest('hex').slice(0, 40)
const entryPath = (account, fileId, variant) => path.join(CACHE_DIR, `${entryPrefix(account, fileId)}.${variant}`)

// name -> { size, usedAt }; loaded once, then kept in step with the folder
let index = null
let indexLoading = null
let totalBytes = 0

const loadIndex = () => {
    if (index) return Promise.resolve(index)
    if (!indexLoading) {
        indexLoading = (async () => {
            await fs.promises.mkdir(CACHE_DIR, { recursive: true })
            const found = new Map()
            let bytes = 0
            for (const name of await fs.promises.readdir(CACHE_DIR)) {
                const file = path.join(CACHE_DIR, name)
                // Left behind by a process that stopped in the middle of a write
                if (name.endsWith('.tmp')) {
                    await fs.promises.unlink(file).catch(() => {})
                    continue
                }
                const stat = await fs.promises.stat(file).catch(() => null)
                if (!stat?.isFile()) continue
                found.set(name, { size: stat.size, usedAt: stat.mtimeMs })
                bytes += stat.size
            }
            index = found
            totalBytes = bytes
            return index
        })().finally(() => { indexLoading = null })
    }
    return indexLoading
}

const dropEntry = async (name) => {
    const entry = index?.get(name)
    if (!entry) return
    index.delete(name)
    totalBytes -= entry.size
    await fs.promises.unlink(path.join(CACHE_DIR, name)).catch(() => {})
}

// Least recently used first, down to 90% so it does not run on every write.
// Originals go before the small copies: one takes the room of about 80 copies
// and is only needed to make another size.
const trimCache = async () => {
    if (totalBytes <= MAX_CACHE_BYTES) return
    const isCopy = (name) => (name.endsWith('.original') ? 0 : 1)
    const oldest = [...index.entries()].sort((a, b) => isCopy(a[0]) - isCopy(b[0]) || a[1].usedAt - b[1].usedAt)
    for (const [name] of oldest) {
        if (totalBytes <= MAX_CACHE_BYTES * 0.9) break
        await dropEntry(name)
    }
}

// name -> picture still being written, so nobody waits for the disk
const saving = new Map()

const readCached = async (account, fileId, variant) => {
    try {
        await loadIndex()
        const file = entryPath(account, fileId, variant)
        const name = path.basename(file)
        const unsaved = saving.get(name)
        if (unsaved) return unsaved
        const entry = index.get(name)
        if (!entry) return null
        const raw = await fs.promises.readFile(file).catch(() => null)
        const split = raw ? raw.indexOf(10) : -1
        if (split <= 0) {
            await dropEntry(name)
            return null
        }
        entry.usedAt = Date.now()
        return { mimeType: raw.toString('latin1', 0, split), buffer: raw.subarray(split + 1) }
    } catch (_) {
        return null
    }
}

// A full or read-only disk must never fail the request: the picture is already
// in memory, it just is not kept.
const writeCached = async (account, fileId, variant, picture) => {
    const { mimeType, buffer } = picture
    const file = entryPath(account, fileId, variant)
    const name = path.basename(file)
    const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
    saving.set(name, picture)
    try {
        await loadIndex()
        const data = Buffer.concat([Buffer.from(`${mimeType}\n`, 'latin1'), buffer])
        if (data.length > MAX_CACHE_BYTES / 4) return
        await fs.promises.writeFile(temp, data)
        // Deleted (forgetImage) while it was being written
        if (saving.get(name) !== picture) {
            await fs.promises.unlink(temp).catch(() => {})
            return
        }
        await fs.promises.rename(temp, file)
        totalBytes += data.length - (index.get(name)?.size || 0)
        index.set(name, { size: data.length, usedAt: Date.now() })
        await trimCache()
    } catch (error) {
        await fs.promises.unlink(temp).catch(() => {})
        console.warn('[images] could not cache', error?.code || error?.message || error)
    } finally {
        if (saving.get(name) === picture) saving.delete(name)
    }
}

// Removes every copy of a deleted file
const forgetImage = async (account, fileId) => {
    try {
        await loadIndex()
        const prefix = `${entryPrefix(account, fileId)}.`
        for (const name of [...saving.keys()]) if (name.startsWith(prefix)) saving.delete(name)
        for (const name of [...index.keys()]) if (name.startsWith(prefix)) await dropEntry(name)
    } catch (_) {}
}

// ------------------------------------------------------------------ resizing

// Runs at most `max` tasks at once; the rest wait their turn, up to `maxWaiting`
const limiter = (max, maxWaiting = Infinity) => {
    let running = 0
    const waiting = []
    return async (task) => {
        if (running >= max) {
            if (waiting.length >= maxWaiting) throw Object.assign(new Error('Too many images at once'), { code: 'IMAGE_BUSY' })
            await new Promise((resolve) => waiting.push(resolve))
        } else {
            running += 1
        }
        try {
            return await task()
        } finally {
            const next = waiting.shift()
            if (next) next()
            else running -= 1
        }
    }
}
const withOriginalSlot = limiter(MAX_ORIGINALS, MAX_WAITING)
const withResizeSlot = limiter(MAX_RESIZING)

// Returns the resized copy, or null when the original should be sent instead
// (animated, already small enough, or not readable).
const resizeImage = async (buffer, mimeType, width) => {
    if (!sharp || !isResizable(mimeType)) return null
    const open = () => sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'none' })
    const meta = await open().metadata()
    if ((meta.pages || 1) > 1) return null

    const output = await open()
        .rotate() // Apply the camera's orientation, since the copy drops EXIF
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: width <= 192 ? 82 : 78, effort: 3 })
        .toBuffer()

    // Only worth it if it is smaller; formats browsers cannot show are always converted
    if (output.length >= buffer.length && WEB_SAFE.test(mimeType)) return null
    return { mimeType: 'image/webp', buffer: output }
}

/**
 * A small JPEG for an AI model, at most `side` pixels on its longest side: a
 * model counts a big picture as thousands of words. Null when it is not a
 * picture that can be read (or sharp is missing).
 */
const shrinkForAi = async (buffer, side = 640) => {
    if (!sharp) return null
    try {
        const output = await withResizeSlot(() => sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'none' })
            .rotate()
            .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: 76 })
            .toBuffer())
        return { mimeType: 'image/jpeg', buffer: output }
    } catch (error) {
        console.warn('[images] could not read a picture for the AI:', error?.message || error)
        return null
    }
}

/**
 * Up to four pictures side by side in one square JPEG. An AI model scales every
 * picture to one size, so a grid costs the same as a single photo.
 */
const GRID_SIDE = 1024
const GRID_GAP = 12
const gridForAi = async (pictures) => {
    if (!sharp || pictures.length < 2) return null
    const shown = pictures.slice(0, 4)
    const half = (GRID_SIDE - GRID_GAP) / 2
    // Two photos: one above the other when they are wide, else next to each other
    const { width = 1, height = 1 } = await sharp(shown[0].buffer).metadata()
    const cell = shown.length > 2 ? [half, half] : width >= height ? [GRID_SIDE, half] : [half, GRID_SIDE]
    const across = cell[0] === GRID_SIDE ? 1 : 2
    return withResizeSlot(async () => {
        const cells = await Promise.all(shown.map(({ buffer }) =>
            sharp(buffer).resize({ width: cell[0], height: cell[1], fit: 'contain', background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer()))
        const output = await sharp({ create: { width: GRID_SIDE, height: GRID_SIDE, channels: 3, background: '#ffffff' } })
            .composite(cells.map((input, i) => ({
                input,
                left: (i % across) * (cell[0] + GRID_GAP),
                top: Math.floor(i / across) * (cell[1] + GRID_GAP),
            })))
            .jpeg({ quality: 78 })
            .toBuffer()
        return { mimeType: 'image/jpeg', buffer: output }
    })
}

const inFlight = new Map()

// Runs `task` once for simultaneous requests for the same thing
const once = (key, task) => {
    let promise = inFlight.get(key)
    if (!promise) {
        promise = task().finally(() => inFlight.delete(key))
        inFlight.set(key, promise)
    }
    return promise
}

/**
 * The picture at `width`, or at its original size when it cannot be resized.
 * `loadOriginal` downloads { mimeType, buffer } from Drive, or returns null
 * for files that are not small-enough images; the result is then null too and
 * the caller streams the file as it is. { busy: true } means the same, but only
 * for now: too many pictures are being made, so that answer must not be kept.
 */
const getImage = (account, fileId, width, loadOriginal) =>
    once(`${account}/${fileId}/${width}`, async () => {
        const cached = await readCached(account, fileId, `w${width}`)
        if (cached) return cached

        return withOriginalSlot(() => makeCopy(account, fileId, width, loadOriginal))
    }).catch((error) => {
        if (error?.code === 'IMAGE_BUSY') return { busy: true }
        throw error
    })

const makeCopy = async (account, fileId, width, loadOriginal) => {
    // An avatar is quicker to make from the feed copy than from a 5 MB original
    const smaller = width < FEED_WIDTH / 2 ? await readCached(account, fileId, `w${FEED_WIDTH}`) : null
    const original = smaller
        || await readCached(account, fileId, 'original')
        || await once(`${account}/${fileId}/original`, async () => {
            const loaded = await loadOriginal()
            if (loaded) writeCached(account, fileId, 'original', loaded) // not awaited, never throws
            return loaded
        })
    if (!original) return null

    let resized = null
    try {
        resized = await withResizeSlot(() => resizeImage(original.buffer, original.mimeType, width))
    } catch (error) {
        console.warn('[images] resize failed, sending the original', { account, fileId, error: error?.message || error })
    }
    if (!resized) return original
    writeCached(account, fileId, `w${width}`, resized) // not awaited, never throws
    return resized
}

// The upload is still in memory: keep it and make the feed copy now, so the
// first person to open the picture waits for neither Drive nor the resizing.
// Never throws.
const rememberUpload = async ({ account, fileId, mimeType, buffer }) => {
    if (!account || !fileId || !Buffer.isBuffer(buffer) || buffer.length > MAX_SOURCE_BYTES || !isResizable(mimeType)) return
    const original = { mimeType: String(mimeType).split(';')[0].trim(), buffer }
    await writeCached(account, fileId, 'original', original)
    await getImage(account, fileId, FEED_WIDTH, async () => original).catch(() => {})
}

module.exports = {
    WIDTHS,
    MAX_SOURCE_BYTES,
    CACHE_DIR,
    isAvailable: () => Boolean(sharp),
    isResizable,
    pickWidth,
    readCached,
    getImage,
    resizeImage,
    shrinkForAi,
    gridForAi,
    rememberUpload,
    forgetImage,
}
