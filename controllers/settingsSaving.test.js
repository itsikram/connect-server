// Saving the privacy choices and the name from the Settings screens.
const test = require('node:test')
const assert = require('node:assert/strict')

const { prisma } = require('../utils/db')

const stub = (model, methods) => Object.defineProperty(prisma, model, { value: methods, configurable: true })
const reply = () => ({
    code: 200,
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
})

let saved
stub('setting', {
    findFirst: async () => ({ id: 's1', profile: 'me' }),
    findUnique: async () => ({ id: 's1', profile: 'me' }),
    update: async ({ data }) => { saved = data; return { id: 's1', ...data } },
})
const { updateSetting } = require('./settingsController')

const save = async (body) => {
    saved = null
    const res = reply()
    await updateSetting({ body, profile: { _id: 'me' } }, res, (error) => { throw error })
    return res
}

test('privacy choices are stored as public, fof or om', async () => {
    assert.equal((await save({ postVisibility: 'om' })).code, 200)
    assert.equal(saved.postVisibility, 'om')
    await save({ postVisibility: 'private', connectRequestVisibility: 'friends' })
    assert.equal(saved.postVisibility, 'om')
    assert.equal(saved.connectRequestVisibility, 'fof')
})

test('an unknown privacy choice is refused, never saved as if it worked', async () => {
    const res = await save({ postVisibility: 'nonsense' })
    assert.equal(res.code, 400)
    assert.equal(saved, null)
})

test('saving another setting leaves the privacy choices alone', async () => {
    await save({ showIsTyping: false })
    assert.equal('postVisibility' in saved, false)
})

let userData
stub('user', {
    findUnique: async () => ({ surname: 'Ahmed' }),
    updateMany: async ({ data }) => { userData = data; return { count: 1 } },
})
let profileSaved
stub('profile', {
    count: async () => 0,
    update: async ({ data }) => { profileSaved = data; return {} },
    findUnique: async () => null,
    findFirst: async () => null,
})
const { updateProfile } = require('./profileController')
const saveName = async (body) => {
    userData = null
    profileSaved = null
    await updateProfile({ body, profile: { _id: 'me', user: 'u1', username: 'rahim' } }, reply(), () => {})
}

test('a name without a surname is saved', async () => {
    await saveName({ firstName: ' Rahim ', surname: '' })
    assert.deepEqual(userData, { firstName: 'Rahim', surname: '' })
    assert.equal(profileSaved.fullName, 'Rahim')
})

test('a missing surname keeps the saved one', async () => {
    await saveName({ firstName: 'Karim' })
    assert.deepEqual(userData, { firstName: 'Karim', surname: 'Ahmed' })
    assert.equal(profileSaved.fullName, 'Karim Ahmed')
})

test('no first name leaves the name alone', async () => {
    await saveName({ firstName: '  ', surname: 'X' })
    assert.equal(userData, null)
    assert.equal('fullName' in profileSaved, false)
})
