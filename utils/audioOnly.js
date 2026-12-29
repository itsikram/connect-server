const { Readable } = require('stream')
const { pipeline } = require('stream/promises')
const { planAudioTrack, readAudioTrack } = require('./mp4Audio')

// Serves a stored video without its picture: usually a tenth of the size, so
// it starts sooner and costs less data. Nothing is converted or stored; only
// the list of where the sound sits in each file is remembered.
const MAX_REMEMBERED_BYTES = 32 * 1024 * 1024
// Lists read at the same time, up to 16 MB each. More get the whole file instead.
const MAX_PLANNING = 4
// Reading on this far is quicker than asking storage again.
const READ_ON_BYTES = 1024 * 1024

class HttpError extends Error {
    constructor(status, message = `HTTP ${status}`) {
        super(message)
        this.status = status
    }
}

const readHeader = (headers, name) => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name])

/** { start, end }, null for the whole file, or false when it can't be met. */
const parseRange = (header, size) => {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
    if (!match || (!match[1] && !match[2])) return null
    if (!match[1]) {
        const length = Math.min(size, Number(match[2]))
        return length > 0 && { start: size - length, end: size - 1 }
    }
    const start = Number(match[1])
    const end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
    return start < size && start <= end && { start, end }
}

/** `getStream(account, fileId, range)` is googleDrive.getDriveFileStream. */
const createAudioOnlyHandler = ({ getStream }) => {
    const remembered = new Map() // file -> { plan | reason, bytes }, oldest use first
    const pending = new Map()
    let rememberedBytes = 0

    const open = async (account, fileId, start, end = '') => {
        const upstream = await getStream(account, fileId, `bytes=${start}-${end}`)
        if (!upstream) throw new HttpError(404)
        // A stream given up on half-way may still report that as an error.
        upstream.data.on('error', () => {})
        // Only the very start may come without 206: a server that ignores Range.
        if (upstream.status !== 206 && !(upstream.status === 200 && start === 0)) {
            upstream.data.destroy()
            throw new HttpError(upstream.status === 404 ? 404 : 502, `Storage answered HTTP ${upstream.status}`)
        }
        return upstream
    }

    /** The first `wanted` bytes from `start`, with the stream left open behind them. */
    const openAndRead = async (account, fileId, start, wanted, end) => {
        const { data: stream, headers } = await open(account, fileId, start, end)
        const close = () => stream.destroy()
        try {
            const chunks = stream[Symbol.asyncIterator]()
            const parts = []
            let length = 0
            while (length < wanted) {
                const { value, done } = await chunks.next()
                if (done) break
                parts.push(value)
                length += value.length
            }
            const total = Number(String(readHeader(headers, 'content-range') || '').split('/')[1])
                || Number(readHeader(headers, 'content-length'))
            if (!total) throw new HttpError(502, 'Storage did not tell the file size')
            const data = Buffer.concat(parts)

            const readOn = async function* (from) {
                try {
                    if (from < data.length) yield data.subarray(from)
                    let at = data.length
                    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
                        const skip = Math.max(0, from - at)
                        at += next.value.length
                        if (skip < next.value.length) yield next.value.subarray(skip)
                    }
                } finally {
                    close()
                }
            }
            return { data: data.subarray(0, wanted), total, close, readOn, reached: data.length }
        } catch (error) {
            close()
            throw error
        }
    }

    const remember = (key, result) => {
        const { plan } = result
        const bytes = plan ? plan.head.length + plan.starts.length * 20 : 200
        remembered.set(key, { ...result, bytes })
        rememberedBytes += bytes
        for (const [oldest, entry] of remembered) {
            if (rememberedBytes <= MAX_REMEMBERED_BYTES || oldest === key) break
            remembered.delete(oldest)
            rememberedBytes -= entry.bytes
        }
    }

    /**
     * Where the sound sits in a file. Whoever asks first also gets `opened`, the
     * stream of the file's start, so its sound needs no second trip to storage.
     */
    const getPlan = async (account, fileId) => {
        const key = `${account}/${fileId}`
        const known = remembered.get(key)
        if (known) {
            remembered.delete(key)
            remembered.set(key, known)
            return known
        }
        if (pending.has(key)) return pending.get(key)
        if (pending.size >= MAX_PLANNING) return { plan: null }

        let opened = null
        const job = planAudioTrack(async (start, end) => {
            if (start === 0) {
                opened = await openAndRead(account, fileId, 0, end + 1)
                return opened
            }
            const part = await openAndRead(account, fileId, start, end - start + 1, end)
            part.close()
            return part
        })
            .then((result) => {
                remember(key, result)
                if (result.reason) console.log('[media] no sound-only version', { account, fileId, reason: result.reason })
                return result
            })
            .finally(() => pending.delete(key))
        pending.set(key, job)
        try {
            return { ...await job, opened }
        } catch (error) {
            opened?.close()
            throw error
        }
    }

    return async (req, res) => {
        const { account, fileId } = req.params
        let opened = null
        let source = null
        const closeAll = () => {
            opened?.close()
            source?.destroy()
        }
        res.on('close', closeAll)
        try {
            const found = await getPlan(account, fileId)
            const { plan } = found
            opened = found.opened
            if (res.destroyed) return closeAll()
            if (!plan) {
                // Not cached, so a file that becomes readable later is picked up.
                res.set('Cache-Control', 'no-store')
                return res.redirect(302, req.originalUrl.split('?')[0])
            }

            res.set({
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'public, max-age=31536000, immutable',
                'Content-Type': plan.head.toString('latin1', 8, 12) === 'qt  ' ? 'video/quicktime' : 'audio/mp4',
                ETag: `"${fileId}-audio"`,
                'X-Content-Type-Options': 'nosniff',
            })
            const range = parseRange(req.headers.range, plan.size)
            if (range === false) {
                res.set({ 'Cache-Control': 'no-store', 'Content-Range': `bytes */${plan.size}` })
                return res.status(416).end()
            }
            const { start, end } = range || { start: 0, end: plan.size - 1 }
            if (range) res.status(206).set('Content-Range', `bytes ${start}-${end}/${plan.size}`)
            res.set('Content-Length', String(end - start + 1))
            if (req.method === 'HEAD') return res.end()

            const bytes = readAudioTrack(plan, start, end, async (from, to) => {
                const first = opened
                if (first && !source && from <= first.reached + READ_ON_BYTES) {
                    source = Readable.from(first.readOn(from))
                    return source
                }
                first?.close()
                source = (await open(account, fileId, from, to)).data
                if (res.destroyed) source.destroy()
                return source
            })
            await pipeline(Readable.from(bytes, { objectMode: false }), res)
        } catch (error) {
            // Players drop the connection on every seek and track change.
            if (res.destroyed && (res.headersSent || error?.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
                if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('[media] sound-only stream failed', { account, fileId, error: error?.message || error })
                return undefined
            }
            const missing = error?.status === 404 || error?.code === 404 || error?.response?.status === 404
            if (!missing) console.error('[media] sound-only fetch failed', { account, fileId, error: error?.message || error })
            if (res.headersSent) return res.destroy()
            for (const name of ['ETag', 'Content-Length', 'Content-Range', 'Content-Type']) res.removeHeader(name)
            return res.set('Cache-Control', 'no-store').status(missing ? 404 : 502).end()
        }
        return undefined
    }
}

module.exports = { createAudioOnlyHandler, parseRange }
