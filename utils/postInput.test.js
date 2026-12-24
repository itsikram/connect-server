const test = require('node:test')
const assert = require('node:assert/strict')
const { isWebUrl, readMediaUrl, readGallery, isAudience, readAudience, readText, isCloudinaryUrl } = require('./postInput')

test('a missing picture is null, however the form spelled it', () => {
    for (const value of [undefined, null, '', '  ', 'null', 'NULL', 'undefined']) {
        assert.deepEqual(readMediaUrl(value), { url: null })
    }
})

test('a web address is kept, anything else is invalid', () => {
    assert.deepEqual(readMediaUrl(' https://a.test/api/media/drive1/abcdefghij/a.jpg '), { url: 'https://a.test/api/media/drive1/abcdefghij/a.jpg' })
    assert.deepEqual(readMediaUrl('http://localhost:4000/x.mp4'), { url: 'http://localhost:4000/x.mp4' })
    for (const value of ['/assets/images/loading.gif', 'not a link', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://', 'https://a b', 42, {}]) {
        assert.deepEqual(readMediaUrl(value), { invalid: true }, String(value))
    }
    assert.equal(isWebUrl(`https://a.test/${'x'.repeat(3000)}`), false)
})

test('gallery: JSON text or an array of web addresses', () => {
    assert.deepEqual(readGallery(undefined), [])
    assert.deepEqual(readGallery(''), [])
    assert.deepEqual(readGallery('[]'), [])
    assert.deepEqual(readGallery('["https://a.test/1.jpg","https://a.test/2.jpg"]'), ['https://a.test/1.jpg', 'https://a.test/2.jpg'])
    assert.deepEqual(readGallery(['https://a.test/1.jpg']), ['https://a.test/1.jpg'])
    assert.equal(readGallery('{oops'), null)
    assert.equal(readGallery('"https://a.test/1.jpg"'), null)
    assert.equal(readGallery(['https://a.test/1.jpg', '/assets/images/loading.gif']), null)
    assert.equal(readGallery(['']), null)
})

test('audience: only 1, 2 and 3; anything else is Only Me', () => {
    assert.equal(readAudience('1'), 1)
    assert.equal(readAudience(2), 2)
    assert.equal(readAudience('3'), 3)
    for (const value of [undefined, null, '', 'everyone', '9', 0, -1, 1.5, NaN, true]) {
        assert.equal(readAudience(value), 3, String(value))
        assert.equal(isAudience(value), false, String(value))
    }
    assert.equal(readAudience(undefined, 1), 1)
})

test('text: kept as written, but only spaces is empty', () => {
    assert.equal(readText('  hello\n'), '  hello\n')
    assert.equal(readText(' \n\t '), '')
    assert.equal(readText(undefined), '')
    assert.equal(readText(12), '12')
})

test('Cloudinary addresses are recognised by host, not by text', () => {
    assert.equal(isCloudinaryUrl('https://res.cloudinary.com/demo/video/upload/v1/a.mp4'), true)
    assert.equal(isCloudinaryUrl('https://x.res.cloudinary.com/demo/video/upload/a.mp4'), true)
    assert.equal(isCloudinaryUrl('https://evil.test/res.cloudinary.com/a.mp4'), false)
    assert.equal(isCloudinaryUrl('https://res.cloudinary.com.evil.test/a.mp4'), false)
    assert.equal(isCloudinaryUrl('not a link'), false)
})
