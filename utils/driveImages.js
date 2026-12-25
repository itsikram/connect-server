const { getDriveFileStream } = require('./googleDrive')
const images = require('./imageVariants')

// Opening files stored in Google Drive, and reading a picture into memory.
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

module.exports = { headerReader, isThrottled, openDriveFile, loadImageFromDrive }
