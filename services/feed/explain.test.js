const test = require('node:test');
const assert = require('node:assert/strict');
const { explain } = require('./explain');

const names = { author: 'Rahim Uddin', who: 'Karim Ali' };

test('a suggested post names the connect who reacted, by first name on the card', () => {
    const told = explain({ relation: 'none', headline: 'social', why: ['social', 'new'], social: 3, who: 'k', how: 'react' }, names);
    assert.equal(told.reason.label, 'Karim and 2 other connects reacted to this');
    assert.equal(told.why[0].text, 'Karim Ali and 2 other connects reacted to this.');
    assert.equal(told.why[1].text, 'It was posted recently.');
    const one = explain({ relation: 'none', headline: 'social', why: ['social'], social: 1, who: 'k', how: 'comment' }, names);
    assert.equal(one.reason.label, 'Karim commented on this');
    const unnamed = explain({ relation: 'none', headline: 'social', why: [], social: 2, how: 'both' }, {});
    assert.equal(unnamed.reason.label, '2 of your connects responded to this');
});

test('topics read well inside a sentence', () => {
    const learned = explain({ relation: 'none', headline: 'topic', why: ['topic'], topic: 'entertainment' }, names);
    assert.equal(learned.reason.label, 'Because you like posts about movies and TV');
    assert.equal(learned.why[0].text, 'You like posts about movies and TV.');
    const picked = explain({ relation: 'none', headline: 'topic', why: ['topic'], topic: 'sports', picked: true }, names);
    assert.equal(picked.why[0].text, 'You chose sports in your feed topics.');
});

test('a connect\'s post has no line on the card but still says why', () => {
    const told = explain({ relation: 'connect', headline: null, why: ['relation', 'interact'] }, names);
    assert.equal(told.reason, null);
    assert.deepEqual(told.why.map((line) => line.text), [
        'You and Rahim Uddin are connects.',
        'You often react to, comment on or chat with Rahim Uddin, or watch their videos.',
    ]);
});

test('every tie to the author has its own wording', () => {
    const line = (context) => explain({ headline: null, why: ['relation'], ...context }, names).why[0].text;
    assert.equal(line({ relation: 'self' }), 'This is your own post.');
    assert.equal(line({ relation: 'close' }), 'You and Rahim Uddin are close connects.');
    assert.equal(line({ relation: 'following' }), 'You follow Rahim Uddin.');
    assert.equal(line({ relation: 'mutual', mutual: 1 }), 'You and Rahim Uddin have 1 mutual connect.');
    assert.equal(line({ relation: 'mutual', mutual: 4 }), 'You and Rahim Uddin have 4 mutual connects.');
    assert.equal(line({ relation: 'none', official: true }), 'Rahim Uddin is an official Connect account.');
});

test('what is shared with the author is never spelled out', () => {
    const told = explain({ relation: 'none', headline: 'know', why: ['profile'] }, names);
    assert.equal(told.reason.label, 'You may know Rahim');
    assert.equal(told.why[0].text, 'You and Rahim Uddin share a workplace, school or area.');
});

test('a seen post that came back says so first', () => {
    const told = explain({ relation: 'connect', headline: null, why: ['relation'], resurfaced: true }, names);
    assert.equal(told.why[0].kind, 'resurfaced');
});

test('no facts kept, nothing made up', () => {
    assert.equal(explain(null), null);
    const plain = explain({ relation: 'none', headline: 'suggested', why: [] }, {});
    assert.deepEqual(plain.reason, { kind: 'suggested', label: 'Suggested for you' });
    // A suggestion with nothing behind it still has an honest answer to "why".
    assert.deepEqual(plain.why.map((line) => line.kind), ['suggested']);
});

test('a video is called a video in every line', () => {
    const context = {
        relation: 'none', headline: 'topic', why: ['interact', 'topic', 'popular'], topic: 'sports', picked: false, social: 0,
    };
    const told = explain(context, { author: 'Rahim Uddin' }, 'video');
    assert.equal(told.reason.label, 'Because you like videos about sports');
    assert.deepEqual(told.why.map((line) => line.text), [
        'You often watch or respond to videos from Rahim Uddin, or chat with them.',
        'You like videos about sports.',
        'Many people reacted to this video.',
    ]);
    assert.equal(explain({ relation: 'self', why: ['relation'] }, {}, 'video').why[0].text, 'This is your own video.');
    assert.match(explain({ relation: 'none', why: [] }, {}, 'video').why[0].text, /^This is a public video\./);
});
