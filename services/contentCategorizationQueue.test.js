// How many AI questions one person's posts may ask.
// Run: node --test services/contentCategorizationQueue.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const { prisma } = require('../utils/db')
const ai = require('../controllers/aiCompleteController')

const saved = new Map() // post id -> the last ai columns
let asked = 0
ai.completeWithPhotos = async () => { asked += 1; return { provider: 'groq', text: '{"categories":["cricket"]}' } }
Object.defineProperty(prisma, 'post', {
    configurable: true,
    value: {
        updateMany: async ({ where, data }) => { saved.set(where.id, data); return { count: 1 } },
        findUnique: async ({ where }) => ({ id: where.id, author: where.id.split('-')[0], caption: `football ${where.id}`, reacts: [] }),
    },
})
const { enqueueCategorization } = require('./contentCategorizationQueue')
const done = async (id) => {
    for (let i = 0; i < 400 && saved.get(id)?.aiStatus !== 'ready'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(saved.get(id)?.aiStatus, 'ready', id)
}

test('one person gets 20 AI answers an hour, more posts are sorted by their words', async () => {
    for (let n = 1; n <= 25; n += 1) enqueueCategorization(`one-${n}`, 'post')
    enqueueCategorization('two-1', 'post')
    await done('two-1')
    assert.equal(asked, 21) // 20 for the first person, 1 for the second
    assert.equal(saved.get('one-20').aiProvider, 'groq')
    assert.equal(saved.get('one-25').aiProvider, 'fallback')
    assert.deepEqual(saved.get('one-25').aiCategories, ['sports'])
    assert.equal(saved.get('two-1').aiProvider, 'groq')
})
