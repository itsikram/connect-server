const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg')
const { v4: uuidv4 } = require('uuid')
const { uploadToDrive, buildMediaUrl } = require('./googleDrive')
const { rememberUpload } = require('./imageVariants')
const { publicGet } = require('./publicFetch')

// Voice notes are recorded as webm/m4a depending on platform. Cloudinary used
// to convert them to mp3 so every client can play them; do the same here.
// The result is held in memory, and a small file can be days of silence, so it
// ends after three hours of sound (130 MB), and two run at the same time.
const MAX_SOUND_SECONDS = 3 * 60 * 60
const MAX_MP3_BYTES = 140 * 1024 * 1024
const CONVERT_MS = 5 * 60 * 1000
const EMPTY_MP3_BYTES = 200 // only the start of the file, no sound
const CONVERTING = 2
const CONVERTS_WAITING = 20
let converting = 0
const convertLine = []

const refuseSound = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status, forPerson: true })

// `input` says where ffmpeg reads. It may open nothing else: a playlist, for
// example, could name files of this server.
const runConversion = (input, buffer) => new Promise((resolve, reject) => {
    const child = spawn(ffmpegInstaller.path, [
        '-hide_banner', '-loglevel', 'error', ...input,
        '-vn', '-t', String(MAX_SOUND_SECONDS), '-acodec', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], timeout: CONVERT_MS, killSignal: 'SIGKILL', windowsHide: true })
    const chunks = []
    let size = 0
    child.stdout.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_MP3_BYTES) child.kill('SIGKILL')
        else chunks.push(chunk)
    })
    child.stdin.on('error', () => {}) // ffmpeg has seen enough
    child.on('error', reject)
    child.on('close', (code) => {
        if (code === 0 && size > EMPTY_MP3_BYTES) resolve(Buffer.concat(chunks))
        else reject(refuseSound('This sound file could not be read'))
    })
    child.stdin.end(buffer)
})

// Phones write the table of contents of an m4a at its end. ffmpeg has to go
// back to the sound after reading it, which only works in a file: from a pipe
// it makes an mp3 without any sound.
const convertToMp3 = async (buffer) => {
    if (buffer.toString('latin1', 4, 8) !== 'ftyp') return runConversion(['-protocol_whitelist', 'pipe', '-i', 'pipe:0'], buffer)
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'connect-sound-'))
    try {
        const file = path.join(folder, 'sound.m4a')
        await fs.promises.writeFile(file, buffer)
        return await runConversion(['-protocol_whitelist', 'file', '-f', 'mov', '-i', file], Buffer.alloc(0))
    } finally {
        await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {})
    }
}

const transcodeToMp3 = async (buffer) => {
    if (converting >= CONVERTING) {
        if (convertLine.length >= CONVERTS_WAITING) throw refuseSound('Too many sound files right now. Please try again in a moment.', 429)
        await new Promise((resolve) => convertLine.push(resolve)) // whoever ends hands on the place
    } else {
        converting += 1
    }
    try {
        return await convertToMp3(buffer)
    } finally {
        const next = convertLine.shift()
        if (next) next()
        else converting -= 1
    }
}

// Files a browser runs as a page or script when somebody opens their address.
// On this app's address such a page could act as the person who opens it.
const RUNNABLE_TYPE = /\b(?:x?html|xml|svg|xslt?)\b|(?:java|ecma|j|live)script|mixed-replace|rfc822/i
const RUNNABLE_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'xht', 'shtml', 'svg', 'svgz', 'xml', 'xsl', 'xslt', 'rdf', 'rss', 'atom', 'js', 'mjs', 'cjs', 'mht', 'mhtml', 'hta'])
const isRunnable = (mimeType, name = '') =>
    RUNNABLE_TYPE.test(String(mimeType || '')) ||
    RUNNABLE_EXTENSIONS.has(path.extname(String(name || '').trim()).slice(1).toLowerCase())
const isDrawing = (mimeType) => /^image\/svg\+xml\b/i.test(String(mimeType || ''))

const getResourceType = (mimeType) => {
    const type = String(mimeType || '').split('/')[0]
    if (type === 'image') return 'image'
    if (type === 'video' || type === 'audio') return 'video'
    return 'raw'
}

// Uploads a multer file to Google Drive and returns a Cloudinary-like result,
// since clients read secure_url / url from the upload response.
// `pool: 'admin'` stores admin assets in the admin Drive
const uploadUserMediaToDrive = async (req, file, { kind = 'file', transcodeAudio = false, pool = 'media' } = {}) => {
    let buffer = file.buffer
    let mimeType = file.mimetype || 'application/octet-stream'
    // Whoever calls this: a page or script is only stored as plain data. A
    // drawing (the site's logo) keeps its type, Routes/mediaRoutes.js never runs it.
    if (isRunnable(mimeType, file.originalname) && !isDrawing(mimeType)) mimeType = 'application/octet-stream'
    const parsed = path.parse(String(file.originalname || 'file'))
    let ext = parsed.ext.replace(/^\./, '').toLowerCase()

    if (transcodeAudio) {
        buffer = await transcodeToMp3(buffer)
        mimeType = 'audio/mpeg'
        ext = 'mp3'
    }

    const base = (parsed.name || kind).replace(/[^a-z0-9_-]/gi, '_').slice(0, 60) || kind
    const name = `${kind}-${Date.now()}-${uuidv4().slice(0, 8)}-${base}${ext ? `.${ext}` : ''}`
    // Admin uploads have no profile: those files belong to the site
    const stored = await uploadToDrive({ buffer, mimeType, name, pool, owner: req.profile?._id || 'admin' })
    // Not awaited: the upload is done, this only makes the first view fast
    rememberUpload({ account: stored.account, fileId: stored.fileId, mimeType, buffer })
    const url = await buildMediaUrl(req, stored)

    return {
        provider: 'gdrive',
        public_id: `${stored.account}/${stored.fileId}`,
        resource_type: getResourceType(mimeType),
        format: ext,
        bytes: stored.size,
        original_filename: parsed.name,
        created_at: new Date().toISOString(),
        url,
        secure_url: url,
    }
}

const guessMimeType = (name, fallback = 'application/octet-stream') => {
    const ext = path.extname(String(name || '')).replace(/^\./, '').toLowerCase()
    return {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
        mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
        mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', aac: 'audio/aac',
        pdf: 'application/pdf',
    }[ext] || fallback
}

/**
 * Stores server-generated media (YouTube downloads, thumbnails, AI images).
 * Google Drive is used whenever Drive storage is on; Cloudinary is only the
 * fallback when an admin turns Drive uploads off. Pass `filePath`, `buffer`
 * or `sourceUrl`. `owner` is the profile it is made for, when there is one.
 * Returns a Cloudinary-like result (secure_url, url, public_id).
 */
const storeMedia = async ({ filePath, buffer, sourceUrl, mimeType, name, kind = 'file', folder, req = null, baseUrl = null, owner = null }) => {
    const { isDriveStorageEnabled, resolveMediaBase, mediaUrlFor } = require('./googleDrive')
    if (await isDriveStorageEnabled()) {
        // Work out the link first, so a missing base URL never leaves an unlinked file in Drive
        const base = await resolveMediaBase(req || baseUrl)
        let size
        if (sourceUrl && !buffer && !filePath) {
            const response = await publicGet(sourceUrl, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: 100 * 1024 * 1024 })
            buffer = Buffer.from(response.data)
            mimeType = mimeType || String(response.headers['content-type'] || '').split(';')[0]
        }
        if (filePath && !buffer) size = (await fs.promises.stat(filePath)).size
        const baseName = name || path.basename(filePath || '') || `${kind}`
        const type = mimeType || guessMimeType(baseName)
        const ext = path.extname(baseName) || ''
        const stem = path.basename(baseName, ext).replace(/[^a-z0-9_-]/gi, '_').slice(0, 60) || kind
        const stored = await uploadToDrive({
            buffer,
            filePath: buffer ? undefined : filePath,
            size: buffer ? buffer.length : size,
            mimeType: type,
            name: `${kind}-${Date.now()}-${uuidv4().slice(0, 8)}-${stem}${ext}`,
            owner,
        })
        const url = mediaUrlFor(base, stored)
        return {
            provider: 'gdrive',
            public_id: `${stored.account}/${stored.fileId}`,
            resource_type: getResourceType(type),
            bytes: stored.size,
            url,
            secure_url: url,
        }
    }

    const { withCloudinaryAccount } = require('./cloudinary')
    const type = mimeType || guessMimeType(name || filePath || sourceUrl || '')
    const resourceType = getResourceType(type)
    return withCloudinaryAccount(resourceType === 'image' ? 'image' : 'video', (cloudinary) => {
        const options = { resource_type: resourceType === 'raw' ? 'auto' : resourceType, ...(folder ? { folder } : {}) }
        if (buffer) {
            return new Promise((resolve, reject) => {
                const stream = cloudinary.uploader.upload_stream(options, (error, result) => (error ? reject(error) : resolve({ provider: 'cloudinary', ...result })))
                stream.end(buffer)
            })
        }
        return cloudinary.uploader.upload(filePath || sourceUrl, options).then((result) => ({ provider: 'cloudinary', ...result }))
    })
}

module.exports = { transcodeToMp3, uploadUserMediaToDrive, storeMedia, guessMimeType, isRunnable, isDrawing }
