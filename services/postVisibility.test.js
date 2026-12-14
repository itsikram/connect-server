// "Who can see your posts" (Setting.postVisibility) decides whose posts,
// videos and stories a viewer gets.
const test = require('node:test')
const assert = require('node:assert/strict')

const { prisma } = require('../utils/db')
const cache = require('../utils/cache')
const { audienceLists, audienceWhere, publicWhere } = require('./contentShape')

const settings = [
    { profile: 'private', postVisibility: 'om' },
    { profile: 'friendOfFriend', postVisibility: 'fof' },
    { profile: 'farAway', postVisibility: 'fof' },
    { profile: 'myConnect', postVisibility: 'fof' },
    // Saved by the AI assistant in older apps.
    { profile: 'oldPrivate', postVisibility: 'private' },
]
// friendOfFriend and I share "bob"; farAway and I share nobody.
const edges = [
    { profile: 'friendOfFriend', connect: 'bob' },
    { profile: 'farAway', connect: 'zed' },
    { profile: 'me', connect: 'bob' },
    { profile: 'me', connect: 'myConnect' },
]

let settingReads = 0
const stub = (model, methods) => {
    Object.defineProperty(prisma, model, { value: methods, configurable: true })
}
stub('setting', {
    findMany: async ({ where }) => {
        settingReads += 1
        return settings.filter((row) => where.postVisibility.in.includes(row.postVisibility))
    },
})
stub('profileConnect', {
    findMany: async ({ where }) =>
        edges.filter((edge) =>
            where.connect
                ? where.profile.in.includes(edge.profile) && where.connect.in.includes(edge.connect)
                : edge.profile === where.profile
        ),
})
stub('block', { findMany: async () => [] })

test('signed out: only people whose posts are Public', async () => {
    const { hidden } = await audienceLists()
    assert.deepEqual([...hidden].sort(), ['farAway', 'friendOfFriend', 'myConnect', 'oldPrivate', 'private'])
    assert.deepEqual(publicWhere({ hidden }).AND[1].OR[1].author.notIn.sort(), ['farAway', 'friendOfFriend', 'myConnect', 'oldPrivate', 'private'])
})

test('signed in: "Only me" is hidden, "Connects of connects" needs a connect in common', async () => {
    const { hidden } = await audienceLists({ _id: 'me' })
    assert.deepEqual([...hidden].sort(), ['farAway', 'oldPrivate', 'private'])
})

test('nobody is hidden from themselves', async () => {
    const { hidden } = await audienceLists({ _id: 'private', connects: [] })
    assert.equal(hidden.includes('private'), false)
})

test('everyone Public: the query stays as it was', async () => {
    assert.deepEqual(audienceWhere('me', { connects: [], blocked: [], hidden: [] }).AND.length, 1)
    assert.deepEqual(audienceWhere('me', { blocked: ['x'], hidden: ['y'] }).AND[1].OR[1].author.notIn, ['x', 'y'])
})

test('a saved setting applies on the next request, and reads are shared until then', async () => {
    cache.clear?.()
    settingReads = 0
    await audienceLists({ _id: 'me' })
    await audienceLists({ _id: 'me' })
    assert.equal(settingReads, 1)
    settings[0].postVisibility = 'public'
    cache.invalidateModels(['Setting'])
    const { hidden } = await audienceLists({ _id: 'me' })
    assert.deepEqual([...hidden].sort(), ['farAway', 'oldPrivate'])
})
