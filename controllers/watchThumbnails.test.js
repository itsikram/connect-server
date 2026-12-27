// Making a video's thumbnail is heavy work: two at once, a short line, and ten
// per person in ten minutes. Run: node --test controllers/watchThumbnails.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
process.env.CLOUDINARY_CLOUD_NAME = 'ourcloud'
process.env.AI_CATEGORIZATION_ENABLED = 'false'
require('../utils/driveSettingsStore').getEffectiveDriveConfig = async () => ({ publicBaseUrl: '' })

// In place of the download and ffmpeg
let running = 0
let most = 0
let made = 0
let takes = 15
const maker = require.resolve('../utils/generateThumbnail')
require.cache[maker] = {
    id: maker, filename: maker, loaded: true,
    exports: async () => {
        running += 1
        most = Math.max(most, running)
        await new Promise((resolve) => setTimeout(resolve, takes))
        running -= 1
        made += 1
        return { secure_url: 'https://res.cloudinary.com/ourcloud/image/upload/v1/made.jpg' }
    },
}
const { prisma } = require('../utils/db')
const added = []
Object.defineProperty(prisma, 'watch', { configurable: true, value: {
    create: async ({ data }) => ({ id: 'w1', ...data }),
    findUnique: async () => null,
    updateMany: async (change) => { added.push(change) },
} })
const { createWatch } = require('./watchController')

const post = async (person) => {
    const res = { code: 200, status(code) { this.code = code; return this }, json(body) { this.body = body; return this } }
    await createWatch({ profile: { _id: person }, body: { caption: 'a', audience: 1, videoUrl: 'https://res.cloudinary.com/ourcloud/video/upload/v1/a.mp4' } }, res, (error) => { throw error })
    assert.equal(res.code, 200)
    return res.body.data.thumbnail.endsWith('/made.jpg')
}

test('many videos at once: two at a time, six wait, the others are posted without one', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => post(`person${i}`)))
    assert.equal(most, 2)
    assert.equal(results.filter(Boolean).length, 8)
    assert.equal(made, 8)
    assert.equal(await post('later'), true) // and the line goes on
})

test('a slow picture does not hold up the answer and is added afterwards', async (t) => {
    // The 20 seconds of the answer pass at once, the picture takes a moment
    const real = setTimeout
    t.mock.method(global, 'setTimeout', (run, ms, ...rest) => real(run, ms === 20000 ? 5 : ms, ...rest))
    takes = 60
    try {
        assert.equal(await post('patient'), false)
        assert.equal(added.length, 0)
        await new Promise((resolve) => real(resolve, 150))
    } finally {
        takes = 15
    }
    assert.equal(added.length, 1)
    assert.equal(added[0].where.id, 'w1')
    assert.match(added[0].data.thumbnail, /made\.jpg$/)
})

test('one person gets ten in ten minutes', async () => {
    const results = []
    for (let i = 0; i < 12; i += 1) results.push(await post('busy'))
    assert.deepEqual(results, [...Array(10).fill(true), false, false])
    assert.equal(await post('somebody else'), true)
})
