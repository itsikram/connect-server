// Which addresses and files from clients are taken. Run: node --test utils/ownMedia.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
process.env.PUBLIC_SERVER_URL = 'https://api.example.com'
process.env.CLOUDINARY_CLOUD_NAME = 'ourcloud'
// The admin's settings live in the database
require('./driveSettingsStore').getEffectiveDriveConfig = async () => ({ publicBaseUrl: '' })
const { ownMediaUrl, parseDriveMediaUrl } = require('./googleDrive')
const { isRunnable } = require('./mediaStorage')

const FILE = '1AbCdEfGhIjKlMnOpQrStUvWxYz_-12'
const OURS = `https://api.example.com/api/media/main/${FILE}/image-1-ab-photo.jpg`

test('what an upload answered is stored as it is', async () => {
    const cloud = 'https://res.cloudinary.com/ourcloud/image/upload/v1/a.jpg'
    for (const url of [OURS, cloud]) assert.equal(await ownMediaUrl(url), url)
})

test('our file behind another host gets our address', async () => {
    assert.equal(await ownMediaUrl(OURS.replace('api.example.com', 'evil.example')), OURS)
    assert.equal(await ownMediaUrl(`${OURS}?w=640#x`), OURS)
    const odd = await ownMediaUrl(`https://evil.example/api/media/main/${FILE}/a"onerror=x'.jpg`)
    assert.match(odd, /^https:\/\/api\.example\.com\/api\/media\/main\/[\w-]+\/[\w.%-]+$/)
})

test('other addresses are refused', async () => {
    for (const url of [
        'https://evil.example/a.jpg',
        'http://127.0.0.1:3306/',
        `https://evil.example/a.jpg?x=/api/media/main/${FILE}/a.jpg`,
        `https://evil.example/#/api/media/main/${FILE}/a.jpg`,
        'https://res.cloudinary.com/somebody/image/upload/v1/a.jpg',
        'https://evilcloudinary.com/ourcloud/image/upload/v1/a.jpg',
        `javascript:alert(1)`,
        '', null, undefined, 5, {}, [OURS],
    ]) assert.equal(await ownMediaUrl(url), null, String(url))
})

test('a file id is only read from the path', () => {
    assert.deepEqual(parseDriveMediaUrl(OURS), { account: 'main', fileId: FILE })
    assert.deepEqual(parseDriveMediaUrl(`/api/media/main/${FILE}`), { account: 'main', fileId: FILE })
    assert.equal(parseDriveMediaUrl(`https://evil.example/?/api/media/main/${FILE}/a.jpg`), null)
})

test('files that a browser runs, by type or by name', () => {
    for (const [type, name] of [
        ['text/html', 'a.txt'], ['TEXT/HTML; charset=utf-8', ''], ['application/xhtml+xml', 'a'], ['image/svg+xml', 'logo.svg'], ['text/xml', 'a'],
        ['application/javascript', 'a'], ['text/plain', 'page.HTML'], ['image/png', 'photo.svg'], ['application/octet-stream', 'a.xhtml'], ['', 'a.mhtml'],
    ]) assert.equal(isRunnable(type, name), true, `${type} ${name}`)
    for (const [type, name] of [
        ['image/jpeg', 'me.jpg'], ['image/heic', 'IMG_1.HEIC'], ['video/mp4', 'html.mp4'], ['audio/mpeg', 'a.mp3'], ['application/pdf', 'a.pdf'], ['text/plain', 'notes.txt'], ['application/zip', 'a.zip'],
        ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'letter.docx'], ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'a.xlsx'], [undefined, undefined],
    ]) assert.equal(isRunnable(type, name), false, `${type} ${name}`)
})
