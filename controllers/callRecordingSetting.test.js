// "Call recording requests" (Ask me / Always decline) through the ordinary
// settings endpoints. Run: node --test controllers/callRecordingSetting.test.js
const test = require('node:test')
const assert = require('node:assert/strict')

const { prisma } = require('../utils/db')

const define = (key, value) => Object.defineProperty(prisma, key, { value, configurable: true })
const reply = () => ({
    code: 200,
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
})

// profile -> mode, as rows of `callrecordingprefs`
const rows = new Map()
let settingUpdates = []
define('setting', {
    findFirst: async ({ where }) => ({ id: 's1', profile: where.profile, showIsTyping: true }),
    update: async ({ data }) => { settingUpdates.push(data); return { id: 's1', profile: 'me', ...data } },
})
define('$executeRawUnsafe', async (sql, profile, mode) => {
    if (/^INSERT/.test(sql)) rows.set(profile, mode)
    return 1
})
define('$queryRawUnsafe', async (sql, profile) => (rows.has(profile) ? [{ mode: rows.get(profile) }] : []))

const { getSetting, updateSetting } = require('./settingsController')
const prefs = require('../utils/callRecordingPrefs')

const save = async (body) => {
    settingUpdates = []
    const res = reply()
    await updateSetting({ body, profile: { _id: 'me' } }, res, (error) => { throw error })
    return res
}
const read = async (profileId) => {
    const res = reply()
    await getSetting({ query: { profileId }, profile: { _id: 'me' } }, res, (error) => { throw error })
    return res
}

test('the default is "ask", shown to the owner', async () => {
    prefs._clearCache()
    const res = await read('me')
    assert.equal(res.body.callRecordingRequests, 'ask')
})

test('"decline" is saved in its own table and comes back from both endpoints', async () => {
    const res = await save({ callRecordingRequests: 'decline' })
    assert.equal(res.code, 200)
    assert.equal(rows.get('me'), 'decline')
    assert.equal(res.body.callRecordingRequests, 'decline')
    // Not written into the settings row (it has no such column).
    assert.ok(settingUpdates.every((data) => !('callRecordingRequests' in data)))
    prefs._clearCache()
    assert.equal((await read('me')).body.callRecordingRequests, 'decline')
    assert.equal(await prefs.getRecordingMode('me'), 'decline')
})

test('an unknown choice is refused and nothing changes', async () => {
    const res = await save({ callRecordingRequests: 'sometimes' })
    assert.equal(res.code, 400)
    assert.equal(rows.get('me'), 'decline')
})

test('other people never see my choice', async () => {
    rows.set('friend', 'decline')
    const res = await read('friend')
    assert.equal('callRecordingRequests' in res.body, false)
})

test('a failed lookup answers "ask"', async () => {
    prefs._clearCache()
    define('$queryRawUnsafe', async () => { throw new Error('db down') })
    assert.equal(await prefs.getRecordingMode('someone'), 'ask')
})
