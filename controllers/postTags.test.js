// People and hashtags in a caption, and texts made to keep the server busy.
// Run: node --test controllers/postTags.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const { prisma } = require('../utils/db')

const asked = []
Object.defineProperty(prisma, 'profile', {
    configurable: true,
    value: { findMany: async ({ where }) => { asked.push(where.username.in); return where.username.in.map((name) => ({ id: `id-of-${name}` })) } },
})
const { extractPostTags } = require('./postController')
const { buildCaptionRequest, readCaption } = require('../utils/photoCaption')

const id = (n) => n.toString(16).padStart(24, '0')
const NAMES = ['Md Ikram', 'রহিম উদ্দিন', "Siobhán O'Neill", 'A', 'Dr. Karim (Dhaka)', 'x'.repeat(191), '😀 Smile', 'Anna-Lena & Co.']
const PLACES = ['', 'at home ', '#Cricket ', 'mail me@example.com ', 'ঢাকায় ', '[draft] ', '(see below)\n', '@friend_1 ']
const captions = []
for (let i = 0; i < 400; i += 1) {
    const mention = (k) => `@[${NAMES[(i + k) % NAMES.length]}](${id(i + k)})`
    captions.push([PLACES[i % 8], i % 3 ? mention(0) : 'no one', ' ', PLACES[(i >> 3) % 8], i % 5 ? '' : mention(3), ' end'].join(''))
}

test('the same people are found as with the old pattern', async () => {
    const old = /@\[[^\]]+\]\(([a-f\d]{24})\)/gi
    let found = 0
    for (const caption of captions) {
        const { mentions } = await extractPostTags(caption)
        const before = [...caption.matchAll(old)].map((match) => match[1])
        found += before.length
        assert.deepEqual(mentions.filter((mention) => !mention.startsWith('id-of-')), [...new Set(before)], caption)
    }
    assert.ok(found > 300)
})

test('the AI gets the same draft as with the old pattern', () => {
    const old = /@\[([^\]]+)\]\([^)\s]+\)/g
    for (const caption of captions) {
        const words = caption.replace(old, '$1').replace(/\s+/g, ' ').trim()
        assert.ok(JSON.stringify(buildCaptionRequest({ draft: caption })).includes(JSON.stringify(words).slice(1, -1)), caption)
        for (const tag of caption.match(old) || []) assert.ok(readCaption('A day out', caption).includes(tag))
    }
})

test('crafted texts of 100,000 characters take milliseconds', async () => {
    for (const piece of ['@[', '@[a', '@[a](', '@[a]', '@', '#', '@a', '[']) {
        const text = piece.repeat(Math.ceil(100000 / piece.length))
        const started = process.hrtime.bigint()
        await extractPostTags(text)
        buildCaptionRequest({ draft: text })
        readCaption('A day out', text)
        const ms = Number(process.hrtime.bigint() - started) / 1e6
        assert.ok(ms < 300, `${piece}: ${Math.round(ms)} ms`)
    }
})

test('a caption full of names asks for a limited number of people', async () => {
    asked.length = 0
    await extractPostTags(Array.from({ length: 5000 }, (_, i) => `@user${i}`).join(' '))
    assert.ok(asked[0].length <= 100)
})
