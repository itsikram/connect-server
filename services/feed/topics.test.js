const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, topicsOfPost, topicList, topicLabel, topicAbout, isTopic } = require('./topics');

test('English captions find their topic by whole words', () => {
    assert.deepEqual(classify({ text: 'Bangladesh won the cricket match! #BPL' }), ['sports']);
    assert.deepEqual(classify({ text: "Cox's Bazar trip with friends" }), ['travel', 'family']);
    // "ai" inside "said", "react" as a verb, "main" and "thing" mean nothing.
    assert.deepEqual(classify({ text: 'said the main thing, react to this' }), []);
});

test('Bangla captions find their topic, with word endings', () => {
    assert.deepEqual(classify({ text: 'ক্রিকেটারদের খেলার মাঠে' }), ['sports']);
    assert.deepEqual(classify({ text: 'চায়ের কাপে আড্ডা' }), ['food', 'daily']);
    assert.deepEqual(classify({ text: 'আলহামদুলিল্লাহ, জুম্মার নামাজ পড়লাম' }), ['religion']);
    assert.deepEqual(classify({ text: 'শুভ সকাল বন্ধুরা' }), ['daily', 'family']);
});

test('a short Bangla word does not match the longer words that start with it', () => {
    // চাই (want) and চার (four) are not চা (tea); হাসিনা is a name, not হাসি (laugh);
    // বাগান (garden) holds গান (song) but is not about music.
    assert.deepEqual(classify({ text: 'আমি চাই চার জন' }), []);
    assert.deepEqual(classify({ text: 'হাসিনা' }), []);
    assert.deepEqual(classify({ text: 'বাগান' }), ['nature']);
});

test('both spellings of a Bangla letter are read the same', () => {
    const oneLetter = 'খেলোয়াড়'.normalize('NFC');
    const withDot = 'খেলোয\u09BCাড\u09BC';
    assert.deepEqual(classify({ text: oneLetter }), ['sports']);
    assert.deepEqual(classify({ text: withDot }), ['sports']);
});

test('hashtags and AI tags count for more than caption words', () => {
    assert.deepEqual(classify({ tags: ['web development', 'CoxsBazar'] }), ['technology', 'travel']);
    assert.equal(classify({ text: 'nice food', tags: ['cricket'] })[0], 'sports');
});

test('a post is read from its caption, feeling, place, hashtags and AI tags', () => {
    assert.deepEqual(topicsOfPost({ caption: 'Eid mubarak' }), ['celebration']);
    assert.deepEqual(topicsOfPost({ caption: '', aiCategories: ['snacks', 'dining'] }), ['food']);
    assert.deepEqual(topicsOfPost({ caption: 'x', aiMetadata: { categories: ['programming'] } }), ['technology']);
    assert.deepEqual(topicsOfPost({ caption: 'Kisui valo lagche na' }), []);
    assert.deepEqual(topicsOfPost(null), []);
});

test('at most three topics, strongest first', () => {
    const topics = classify({ text: 'cricket football food recipe travel trip music song movie film' });
    assert.equal(topics.length, 3);
});

test('every topic has a name for the picker and a wording for sentences', () => {
    const list = topicList();
    assert.ok(list.length >= 20);
    for (const { key, label } of list) {
        assert.ok(isTopic(key));
        assert.equal(topicLabel(key), label);
        assert.ok(topicAbout(key).length > 2);
    }
    assert.equal(topicAbout('entertainment'), 'movies and TV');
    assert.equal(isTopic('nonsense'), false);
});
