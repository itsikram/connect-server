/**
 * Sound-only view of an MP4/MOV file, without converting or storing anything.
 *
 * An MP4 keeps its sound and picture as separate samples inside one `mdat`,
 * and lists in `moov` where each of them is. planAudioTrack() reads only that
 * list and works out a new, smaller file: the same `ftyp`, a `moov` with just
 * the audio track, and an `mdat` with just the audio samples. Its size is known
 * up front, so it can be seeked and resumed like any other file.
 *
 * readAudioTrack() then produces any part of that file by copying the matching
 * bytes out of the original.
 */

const HEAD_BYTES = 256 * 1024
const MAX_MOOV_BYTES = 16 * 1024 * 1024 // some nine hours of video
const MAX_BOXES = 5000 // side by side; real files have a few dozen
const MAX_TOP_LEVEL_BOXES = 16
// Reading on through this much picture costs less than asking for a new part.
const MAX_GAP_BYTES = 8 * 1024 * 1024
const MAX_UINT32 = 0xffffffff
// Anything else (raw PCM, old speech codecs) has sample tables with odd rules.
const CODECS = new Set(['mp4a', 'Opus', 'ac-3', 'ec-3', 'alac', 'fLaC', '.mp3'])

class NoAudioOnly extends Error {}
const no = (reason) => { throw new NoAudioOnly(reason) }

/** Child boxes of `buf` as { type, start, body, end }. */
const boxes = (buf, start = 0, end = buf.length) => {
    const found = []
    let pos = start
    while (pos + 8 <= end) {
        let size = buf.readUInt32BE(pos)
        let header = 8
        if (size === 1) {
            if (pos + 16 > end) break
            size = Number(buf.readBigUInt64BE(pos + 8))
            header = 16
        } else if (size === 0) {
            size = end - pos
        }
        if (size < header || pos + size > end || found.length >= MAX_BOXES) no('damaged file index')
        found.push({ type: buf.toString('latin1', pos + 4, pos + 8), start: pos, body: pos + header, end: pos + size })
        pos += size
    }
    return found
}

const find = (buf, parent, ...path) => {
    let box = parent
    for (const type of path) {
        box = boxes(buf, box.body, box.end).find((item) => item.type === type)
        if (!box) return null
    }
    return box
}

const makeBox = (type, ...parts) => {
    const size = parts.reduce((sum, part) => sum + part.length, 8)
    const header = Buffer.alloc(8)
    header.writeUInt32BE(size, 0)
    header.write(type, 4, 'latin1')
    return Buffer.concat([header, ...parts], size)
}

/** Finds `moov` (before or after the media itself) and reads it with `ftyp`. */
const readIndex = async (readRange) => {
    const { data: head, total } = await readRange(0, HEAD_BYTES - 1)
    let held = { at: 0, data: head }
    const slice = async (start, end) => {
        if (start < held.at || end > held.at + held.data.length) {
            // Some more than asked: an index at the end then takes one trip, not two.
            const { data } = await readRange(start, Math.min(total, Math.max(end, start + HEAD_BYTES)) - 1)
            held = { at: start, data }
            if (data.length < end - start) throw new Error('Short read')
        }
        return held.data.subarray(start - held.at, end - held.at)
    }

    let ftyp = null
    let pos = 0
    for (let i = 0; i < MAX_TOP_LEVEL_BOXES && pos + 8 <= total; i += 1) {
        const header = await slice(pos, Math.min(pos + 16, total))
        const type = header.toString('latin1', 4, 8)
        let size = header.readUInt32BE(0)
        if (size === 1 && header.length >= 16) size = Number(header.readBigUInt64BE(8))
        else if (size === 0) size = total - pos
        if (i === 0 && type !== 'ftyp') no('not an MP4 file')
        if (size < 8 || pos + size > total) no('damaged file')
        if (type === 'ftyp') {
            if (size > 4096) no('damaged file')
            ftyp = Buffer.from(await slice(pos, pos + size))
        } else if (type === 'moof') {
            no('fragmented file')
        } else if (type === 'moov') {
            if (size > MAX_MOOV_BYTES) no('file index too big')
            return { ftyp, moov: await slice(pos, pos + size), total }
        }
        pos += size
    }
    return no('no file index')
}

const readTrack = (moov, trak) => {
    const handler = find(moov, trak, 'mdia', 'hdlr')
    const stbl = find(moov, trak, 'mdia', 'minf', 'stbl')
    if (!handler || !stbl) return null
    return { trak, stbl, kind: moov.toString('latin1', handler.body + 8, handler.body + 12) }
}

/** Where each run of audio samples is: file offset and size of every chunk. */
const readChunks = (moov, stbl) => {
    const table = {}
    for (const box of boxes(moov, stbl.body, stbl.end)) table[box.type] = box
    const { stsc, stsz } = table
    const offsets = table.stco || table.co64
    if (!stsc || !stsz || !offsets) no('no sample list')

    const wide = !table.stco
    const count = moov.readUInt32BE(offsets.body + 4)
    if (!count) no('empty audio track')
    if (offsets.body + 8 + count * (wide ? 8 : 4) > offsets.end) no('damaged file index')

    const fixedSize = moov.readUInt32BE(stsz.body + 4)
    const samples = moov.readUInt32BE(stsz.body + 8)
    if (!fixedSize && stsz.body + 12 + samples * 4 > stsz.end) no('damaged file index')

    const runs = moov.readUInt32BE(stsc.body + 4)
    if (!runs || stsc.body + 8 + runs * 12 > stsc.end) no('damaged file index')

    const starts = new Float64Array(count)
    const sizes = new Uint32Array(count)
    let sample = 0
    let run = 0
    let perChunk = 0
    let previousEnd = 0
    for (let chunk = 0; chunk < count; chunk += 1) {
        while (run < runs && moov.readUInt32BE(stsc.body + 8 + run * 12) <= chunk + 1) {
            perChunk = moov.readUInt32BE(stsc.body + 12 + run * 12)
            run += 1
        }
        const last = Math.min(samples, sample + perChunk)
        let size = fixedSize * (last - sample)
        if (!fixedSize) {
            for (let i = sample; i < last; i += 1) size += moov.readUInt32BE(stsz.body + 12 + i * 4)
        }
        sample = last
        const at = offsets.body + 8 + chunk * (wide ? 8 : 4)
        const start = wide ? Number(moov.readBigUInt64BE(at)) : moov.readUInt32BE(at)
        if (start < previousEnd) no('audio stored out of order')
        starts[chunk] = start
        sizes[chunk] = size
        previousEnd = start + size
    }
    if (sample !== samples) no('damaged file index')
    return { starts, sizes, end: previousEnd }
}

/** Copies `box`, replacing the boxes on `path` and dropping the `skip` ones. */
const rebuild = (moov, box, path, replacement, skip = []) => {
    const [next, ...rest] = path
    const parts = []
    for (const child of boxes(moov, box.body, box.end)) {
        if (skip.includes(child.type)) continue
        if (child.type !== next) parts.push(moov.subarray(child.start, child.end))
        else if (rest.length) parts.push(rebuild(moov, child, rest, replacement))
        else parts.push(replacement)
    }
    return makeBox(box.type, ...parts)
}

/** The movie's length is its longest track's; without the picture, the sound's. */
const movieHeader = (moov, mvhd, trak) => {
    const copy = Buffer.from(moov.subarray(mvhd.start, mvhd.end))
    const tkhd = find(moov, trak, 'tkhd')
    if (!tkhd || moov[mvhd.body] !== 0 || moov[tkhd.body] !== 0) return copy
    const duration = moov.readUInt32BE(tkhd.body + 20)
    if (duration && duration !== MAX_UINT32) copy.writeUInt32BE(duration, mvhd.body - mvhd.start + 16)
    return copy
}

/**
 * `readRange(start, end)` resolves to { data, total } for those bytes
 * (inclusive). Resolves to { plan } or, for a file that can't be split this way
 * or has no picture to leave out, { reason }.
 */
const planAudioTrack = async (readRange) => {
    try {
        const { ftyp, moov, total } = await readIndex(readRange)
        const [root] = boxes(moov)
        const children = boxes(moov, root.body, root.end)
        const mvhd = children.find((box) => box.type === 'mvhd')
        if (!mvhd) no('damaged file index')
        if (children.some((box) => box.type === 'mvex')) no('fragmented file')

        const tracks = children.filter((box) => box.type === 'trak').map((trak) => readTrack(moov, trak)).filter(Boolean)
        const audio = tracks.find((track) => track.kind === 'soun')
        if (!audio) no('no sound')
        if (!tracks.some((track) => track.kind === 'vide')) no('already sound only')

        const stsd = find(moov, audio.stbl, 'stsd')
        const codec = stsd && moov.toString('latin1', stsd.body + 12, stsd.body + 16)
        if (!CODECS.has(codec)) no(`unsupported sound format ${JSON.stringify(codec)}`)

        const { starts, sizes, end } = readChunks(moov, audio.stbl)
        if (end > total) no('damaged file index')
        const count = starts.length
        let audioBytes = 0
        for (let i = 0; i < count; i += 1) audioBytes += sizes[i]

        // The new index is the same size whatever the offsets are, so build it
        // once to learn where the audio starts and then fill them in.
        const offsetTable = Buffer.alloc(8 + count * 4)
        offsetTable.writeUInt32BE(count, 4)
        const wide = !find(moov, audio.stbl, 'stco')
        const build = () => makeBox(
            'moov',
            movieHeader(moov, mvhd, audio.trak),
            rebuild(
                moov,
                audio.trak,
                ['mdia', 'minf', 'stbl', wide ? 'co64' : 'stco'],
                makeBox('stco', offsetTable),
                ['tref', 'udta', 'meta'],
            ),
        )
        const dataStart = ftyp.length + build().length + 8
        const size = dataStart + audioBytes
        if (size > MAX_UINT32) no('too long')

        // Position of each chunk in the new file.
        const placed = new Float64Array(count)
        let at = dataStart
        for (let i = 0; i < count; i += 1) {
            placed[i] = at
            offsetTable.writeUInt32BE(at, 8 + i * 4)
            at += sizes[i]
        }
        const mdat = Buffer.alloc(8)
        mdat.writeUInt32BE(audioBytes + 8, 0)
        mdat.write('mdat', 4, 'latin1')

        return { plan: { head: Buffer.concat([ftyp, build(), mdat]), size, starts, sizes, placed } }
    } catch (error) {
        if (error instanceof NoAudioOnly) return { reason: error.message }
        throw error
    }
}

/** Last chunk that begins at or before `position` in the new file. */
const chunkAt = (placed, position) => {
    let low = 0
    let high = placed.length - 1
    while (low < high) {
        const middle = (low + high + 1) >> 1
        if (placed[middle] <= position) low = middle
        else high = middle - 1
    }
    return low
}

/**
 * Yields bytes `from`..`to` (inclusive) of the sound-only file.
 * `openRange(start, end)` resolves to a stream of those bytes of the original.
 */
async function* readAudioTrack(plan, from, to, openRange, maxGap = MAX_GAP_BYTES) {
    const { head, starts, sizes, placed } = plan
    if (from < head.length) yield head.subarray(from, Math.min(head.length, to + 1))
    if (to < head.length) return

    let chunk = chunkAt(placed, Math.max(from, head.length))
    const lastChunk = chunkAt(placed, to)
    // The part of a chunk that was asked for, as offsets in the original file.
    const part = (i) => ({
        start: starts[i] + Math.max(0, from - placed[i]),
        end: starts[i] + Math.min(sizes[i], to + 1 - placed[i]),
    })

    while (chunk <= lastChunk) {
        let stop = chunk
        while (stop < lastChunk && starts[stop + 1] - (starts[stop] + sizes[stop]) <= maxGap) stop += 1
        let position = part(chunk).start
        const stream = await openRange(position, part(stop).end - 1)
        try {
            for await (const data of stream) {
                const dataEnd = position + data.length
                const pieces = []
                while (chunk <= stop) {
                    const { start, end } = part(chunk)
                    if (start >= dataEnd) break
                    const a = Math.max(start, position)
                    const b = Math.min(end, dataEnd)
                    if (b > a) pieces.push(data.subarray(a - position, b - position))
                    if (end > dataEnd) break
                    chunk += 1
                }
                position = dataEnd
                if (pieces.length) yield pieces.length === 1 ? pieces[0] : Buffer.concat(pieces)
                if (chunk > stop) break
            }
        } finally {
            stream.destroy()
        }
        if (chunk <= stop) throw new Error('The original file ended early')
    }
}

module.exports = { planAudioTrack, readAudioTrack }
