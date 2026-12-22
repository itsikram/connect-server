// The "People nearby" switch through the ordinary settings endpoints.
// Run: node --test controllers/nearbySetting.test.js
const test = require('node:test')
const assert = require('node:assert/strict')

const { prisma } = require('../utils/db')

const define = (key, value) => Object.defineProperty(prisma, key, { value, configurable: true })
const reply = () => ({
    code: 200,
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
})

// table -> (profile -> mode)
const tables = { nearbyprefs: new Map(), callrecordingprefs: new Map() }
const tableOf = (sql) => (sql.includes('nearbyprefs') ? tables.nearbyprefs : tables.callrecordingprefs)
let settingUpdates = []
define('setting', {
    findFirst: async ({ where }) => ({ id: 's1', profile: where.profile, showIsTyping: true }),
    update: async ({ data }) => { settingUpdates.push(data); return { id: 's1', profile: 'me', ...data } },
})
define('$executeRawUnsafe', async (sql, profile, mode) => {
    if (/^INSERT/.test(sql)) tableOf(sql).set(profile, mode)
    return 1
})
define('$queryRawUnsafe', async (sql, profile) => {
    const rows = tableOf(sql)
    return rows.has(profile) ? [{ mode: rows.get(profile) }] : []
})

const { getSetting, updateSetting } = require('./settingsController')
const store = require('../utils/nearbyStore')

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

test('someone who never chose reads as "ask", which is not on', async () => {
    store._clearCache()
    assert.equal((await read('me')).body.nearbyPeople, 'ask')
})

test('the switch is saved in its own table, not in the settings row', async () => {
    const res = await save({ nearbyPeople: true })
    assert.equal(res.code, 200)
    assert.equal(res.body.nearbyPeople, 'on')
    assert.equal(tables.nearbyprefs.get('me'), 'on')
    assert.ok(settingUpdates.every((data) => !('nearbyPeople' in data)))
    store._clearCache()
    assert.equal((await read('me')).body.nearbyPeople, 'on')
})

test('turning it off is saved too', async () => {
    assert.equal((await save({ nearbyPeople: false })).body.nearbyPeople, 'off')
    assert.equal(tables.nearbyprefs.get('me'), 'off')
    assert.equal(await store.getMode('me'), 'off')
})

test('anything else is refused and changes nothing', async () => {
    const res = await save({ nearbyPeople: 'everyone' })
    assert.equal(res.code, 400)
    assert.equal(tables.nearbyprefs.get('me'), 'off')
})

test("another person's choice is not shown", async () => {
    tables.nearbyprefs.set('other', 'on')
    assert.equal('nearbyPeople' in (await read('other')).body, false)
})

test('saving another setting leaves the choice alone', async () => {
    tables.nearbyprefs.set('me', 'on')
    store._clearCache()
    const res = await save({ showIsTyping: false })
    assert.equal(res.code, 200)
    assert.equal(tables.nearbyprefs.get('me'), 'on')
    assert.equal('nearbyPeople' in res.body, false)
})
