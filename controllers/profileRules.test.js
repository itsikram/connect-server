// What others see of a profile, what people may write to their own profile and
// settings, and what the server asks the map service for.
// Run: node --test controllers/profileRules.test.js
const test = require('node:test')
const assert = require('node:assert/strict')

const { prisma } = require('../utils/db')
const { forViewer } = require('../utils/profileGraph')

const stub = (model, methods) => Object.defineProperty(prisma, model, { value: methods, configurable: true })
const reply = () => ({
    code: 200,
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
})

const [ME, FRIEND, STRANGER, ENEMY] = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(24))

// ── what others see ─────────────────────────────────────────────────────
const fullRow = () => ({
    id: ME, _id: ME, username: 'me', nickname: '', fullName: 'Me Test', bio: 'hi', presentAddress: 'Dhaka',
    schools: [{ name: 'S', degree: 'D' }], isActive: true, lastActive: new Date(), lastEmotionText: 'Happy',
    settings: { a: 1 }, appMenuOrder: ['x'], pendingConnectRelations: [{ requester: STRANGER }], aNewColumn: 'x',
    user: { id: 'u1', firstName: 'Me', surname: 'Test', email: 'me@example.com', faceLoginEnabled: true },
    connects: [FRIEND], following: [FRIEND, STRANGER], followers: [FRIEND], followersCount: 1, followingCount: 2,
    connectReqs: [STRANGER], blockedUsers: [ENEMY],
})

test('the own profile is complete', () => {
    assert.deepEqual(Object.keys(forViewer(fullRow(), ME)).sort(), Object.keys(fullRow()).sort())
})

test('others get only named columns: a new column stays private', () => {
    const seen = forViewer(fullRow(), FRIEND)
    for (const key of ['settings', 'appMenuOrder', 'pendingConnectRelations', 'aNewColumn']) assert.equal(key in seen, false, key)
    assert.deepEqual(seen.user, { id: 'u1', _id: 'u1', firstName: 'Me', surname: 'Test' })
    assert.equal(seen.presentAddress, 'Dhaka')
    assert.deepEqual([seen.connectReqs, seen.blockedUsers], [[], []])
    assert.equal(seen.lastEmotionText, 'Happy')
    assert.equal('lastEmotionText' in forViewer(fullRow(), STRANGER), false)
})

test('people find themselves among the requests and the blocks, and nobody else', () => {
    assert.deepEqual(forViewer(fullRow(), STRANGER).connectReqs, [STRANGER])
    assert.deepEqual(forViewer(fullRow(), ENEMY).blockedUsers, [ENEMY])
    assert.deepEqual(forViewer(fullRow(), null).connectReqs, [])
})

test('a blocked person sees name and picture, not whom they know or when they are there', () => {
    const seen = forViewer(fullRow(), ENEMY)
    assert.equal(seen.fullName, 'Me Test')
    assert.deepEqual([seen.connects, seen.following, seen.followers], [[], [], []])
    assert.deepEqual([seen.followersCount, seen.followingCount, seen.isActive, seen.lastActive], [0, 0, false, null])
    assert.equal('presentAddress' in seen, false)
})

// ── what people write to their own profile ──────────────────────────────
let written
let posts
stub('profile', {
    count: async () => 0,
    update: async ({ data }) => { written = data; return {} },
    updateMany: async ({ data }) => { written = data; return { count: 1 } },
    findUnique: async () => ({ id: ME, profilePic: 'https://lh3.googleusercontent.com/a/old', coverPic: 'https://old.example/c.jpg' }),
    findFirst: async () => null,
    findMany: async () => [],
})
stub('post', { create: async ({ data }) => { posts.push(data); return data } })
const profiles = require('./profileController')
const send = async (handler, body) => {
    written = null
    posts = []
    const res = reply()
    const req = { body, query: {}, headers: {}, get: () => undefined, profile: { _id: ME, id: ME, user: 'u1', username: 'me' }, app: { get: () => null } }
    await handler(req, res, (error) => { throw error })
    return res
}

test('only named columns are written, everything else is ignored', async () => {
    await send(profiles.updateProfile, {
        nickname: 'Nick', isVerified: true, isOfficial: true, id: 'x', user: 'u2', deviceTokens: ['t'], browserIds: [], webPushSubscriptions: [],
        settings: {}, pendingConnectRelations: [], lastWeeklyRecapAt: 1, isActive: true, lastActive: 1, lastEmotion: 'x',
        fullName: 'Connect Support', profilePic: 'https://evil.test/x', coverPic: 'https://evil.test/x', constructor: 'x',
    })
    assert.deepEqual(written, { nickname: 'Nick' })
})

test('a value of the wrong kind or size is refused with a text', async () => {
    for (const body of [
        { nickname: 'x'.repeat(65) }, { bio: 'x'.repeat(256) }, { bio: 5 }, { presentAddress: 'x'.repeat(501) }, { schools: 'x' },
        { schools: Array(51).fill({ name: 'x' }) }, { schools: [{ name: { a: 1 } }] }, { appMenuOrder: ['x'.repeat(101)] }, { username: ['a'] },
        { username: 'F'.repeat(24) }, { username: `c${'a'.repeat(24)}` }, { username: '  ' }, { lastLocation: { latitude: 95, longitude: 1 } }, { lastLocation: 'x' },
        { firstName: 'x'.repeat(200), surname: '' },
    ]) {
        const res = await send(profiles.updateProfile, body)
        assert.equal(res.code, 400, JSON.stringify(body).slice(0, 60))
        assert.equal(typeof res.body.message, 'string')
        assert.equal(written, null)
    }
})

test('a position and a school are stored without what else was sent along', async () => {
    await send(profiles.updateProfile, {
        lastLocation: { latitude: 23.8, longitude: 90.4, timestamp: 5, accuracy: 9, speed: null, note: 'x' }, schools: [{ name: 'S', degree: 'D', extra: 'x' }, null],
    })
    assert.deepEqual(written, { schools: [{ name: 'S', degree: 'D' }], lastLocation: { latitude: 23.8, longitude: 90.4, timestamp: 5, accuracy: 9 } })
})

test('pictures: a file of this app or the one that is there', async () => {
    process.env.CLOUDINARY_CLOUD_NAME = 'kit-cloud'
    const own = 'https://res.cloudinary.com/kit-cloud/image/upload/v1/a.jpg'
    for (const value of ['https://evil.test/x.png', 'https://res.cloudinary.com/other/image/upload/a.jpg', { a: 1 }, undefined]) {
        assert.equal((await send(profiles.updateCoverPost, { coverPicUrl: value })).code, 400)
        assert.equal((await send(profiles.updateProfilePic, { profilePicUrl: value })).code, 400)
        assert.equal(written, null)
        assert.equal(posts.length, 0)
    }
    await send(profiles.updateProfilePic, { profilePicUrl: own, type: 'ad', caption: 'new' })
    assert.deepEqual([written.profilePic, posts[0].type, posts[0].photos], [own, 'post', own])
    await send(profiles.updateProfilePic, { profilePicUrl: 'https://lh3.googleusercontent.com/a/old', type: 'profilePic' })
    assert.deepEqual([written.profilePic, posts[0].type], ['https://lh3.googleusercontent.com/a/old', 'profilePic'])
    await send(profiles.updateCoverPost, { coverPicUrl: 'https://old.example/c.jpg' })
    assert.equal(written.coverPic, 'https://old.example/c.jpg')
    assert.equal((await send(profiles.updateProfilePic, { profilePicUrl: own, caption: 'x'.repeat(70000) })).code, 400)
})

// ── places near a point ─────────────────────────────────────────────────
const places = async (query, answer) => {
    const asked = []
    const realFetch = global.fetch
    const log = console.error
    console.error = () => {}
    global.fetch = async (url, options) => { asked.push(new URLSearchParams(options.body).get('data')); return answer() }
    try {
        const res = reply()
        await profiles.getNearbyPlaces({ query }, res, (error) => { throw error })
        return { res, asked }
    } finally {
        global.fetch = realFetch
        console.error = log
    }
}
const POINT = { latitude: '23.810345', longitude: '90.412567' }

test('the map service gets a small area and a rounded point', async () => {
    const found = JSON.stringify({ elements: [{ type: 'node', id: 1, lat: 23.8, lon: 90.4, tags: { name: 'Tea', amenity: 'cafe' } }] })
    for (const [radius, metres] of [['2000', 2000], ['9000000', 5000], ['-5', 100], ['x', 2000], [undefined, 2000]]) {
        const { res, asked } = await places({ ...POINT, radius }, () => new Response(found))
        assert.equal(res.body.places[0].name, 'Tea')
        assert.ok(asked[0].includes(`around:${metres},23.81,90.413`), asked[0].slice(0, 160))
        assert.ok(/out center tags \d+;/.test(asked[0]))
    }
})

test('a failed or a huge answer gives a short text without the reason', async () => {
    for (const answer of [() => { throw new Error('connect ECONNREFUSED 10.0.0.5:443') }, () => new Response('secret page', { status: 500 }), () => new Response('x'.repeat(6 * 1024 * 1024))]) {
        const { res } = await places(POINT, answer)
        assert.equal(res.code, 500)
        assert.deepEqual(res.body, { message: 'Failed to fetch nearby places' })
    }
})

// ── settings ────────────────────────────────────────────────────────────
let saved
stub('setting', {
    findFirst: async () => ({ id: 's1', profile: ME, chatBackground: 'https://old.example/bg.jpg' }),
    update: async ({ data }) => { saved = data; return { id: 's1', chatBackground: 'https://old.example/bg.jpg', ...data } },
})
const settings = require('./settingsController')
const save = (body) => { saved = null; return send(settings.updateSetting, body) }

test('settings: unknown names are ignored, values that do not fit are refused', async () => {
    await save({ themeMode: 'light', ringtone: '3', volumeLevel: 80, id: 'x', createdAt: 1, profile: STRANGER, username: 'x', showIsTyping: null })
    assert.deepEqual(saved, { themeMode: 'light', ringtone: 3 })
    for (const body of [
        { themeMode: 'x'.repeat(40) }, { themeMode: { a: 1 } }, { showIsTyping: 'maybe' }, { connectChatSettings: [1] },
        { connectChatSettings: { a: 'x'.repeat(300 * 1024) } }, { chatBackground: 'https://evil.test/x.png' },
    ]) {
        assert.equal((await save(body)).code, 400, JSON.stringify(body).slice(0, 60))
        assert.equal(saved, null)
    }
})

test('settings: the background that is there stays, and it can be taken away', async () => {
    await save({ chatBackground: 'https://old.example/bg.jpg' })
    assert.equal(saved.chatBackground, 'https://old.example/bg.jpg')
    assert.equal((await save({ chatBackground: '' })).code, 200)
    assert.equal(saved.chatBackground, '')
})

test('settings of somebody else look like the usual ones', async () => {
    const res = reply()
    await settings.getSetting({ query: { profileId: STRANGER }, profile: { _id: ME } }, res, (error) => { throw error })
    assert.equal(res.body.newMessageReceived, true)
    assert.equal('chatBackground' in res.body, false)
})
