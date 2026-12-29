const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { categorizeContent, contentText, contentHash, mediaUrlFor } = require('./aiCategorizationService');

test('contentText combines supported post and watch fields', () => {
    const text = contentText({ caption: 'Fitness tips', feeling: 'motivated', location: 'Dhaka' }, 'watch');
    assert.match(text, /Fitness tips/);
    assert.match(text, /motivated/);
    assert.match(text, /Dhaka/);
});

test('contentText does not manufacture text for an empty post', () => {
    assert.equal(contentText({}, 'post'), '');
});

test('contentHash is deterministic and changes with content', () => {
    assert.equal(contentHash('same'), contentHash('same'));
    assert.notEqual(contentHash('same'), contentHash('different'));
});

test('media URLs change the categorization hash', () => {
    assert.notEqual(contentHash('caption\nhttps://example.com/a.jpg'), contentHash('caption\nhttps://example.com/b.jpg'));
});

test('mediaUrlFor selects post images and watch thumbnails', () => {
    assert.equal(mediaUrlFor({ photos: 'https://example.com/post.jpg' }, 'post'), 'https://example.com/post.jpg');
    assert.equal(mediaUrlFor({ thumbnail: 'https://example.com/thumb.jpg', videoUrl: 'https://example.com/video.mp4' }, 'watch'), 'https://example.com/thumb.jpg');
});

test('a picture that is not in this app\'s storage is never opened', async () => {
    const asked = [];
    const original = axios.get;
    axios.get = async (url) => { asked.push(url); throw new Error('connect ECONNREFUSED 10.1.2.3:80'); };
    try {
        for (const photos of ['http://127.0.0.1:3306/a.jpg', 'http://10.1.2.3/', 'https://evil.example/a.jpg', 'https://evil.example/res.cloudinary.com/a.jpg']) {
            const result = await categorizeContent({ content: { photos }, kind: 'post' });
            assert.equal(result.error || null, null, photos);
        }
        assert.deepEqual(asked, []);

        // Our own is opened, and why that failed stays on this server.
        const result = await categorizeContent({ content: { photos: 'https://res.cloudinary.com/demo/image/upload/a.jpg' }, kind: 'post' });
        assert.equal(asked.length, 1);
        assert.doesNotMatch(JSON.stringify(result), /10\.1\.2\.3|ECONNREFUSED/);
    } finally {
        axios.get = original;
    }
});
