// Run: node --test utils/liveMoods.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveMoods } = require('./liveMoods');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const create = () => {
    const ended = [];
    const moods = createLiveMoods({
        onEnd: (from, to) => ended.push(`${from}>${to}`),
        leaveGraceMs: 30,
        disconnectGraceMs: 120,
    });
    return { moods, ended };
};

test('a short loss of connection keeps the expression, a long one ends it', async () => {
    const { moods, ended } = create();
    moods.set('a', 'b', 's1', 'smile');
    moods.disconnected('s1');
    await sleep(40);
    assert.equal(moods.get('a', 'b'), 'smile');
    // Back on a new socket, which now owns it.
    moods.joined('a', 'b', 's2');
    await sleep(160);
    assert.equal(moods.get('a', 'b'), 'smile');
    moods.disconnected('s1');
    assert.equal(moods.stop('a', 'b', 's1'), false, 'the old socket has no say');
    moods.disconnected('s2');
    await sleep(180);
    assert.equal(moods.get('a', 'b'), null);
    assert.deepEqual(ended, ['a>b']);
    assert.equal(moods.size, 0);
});

test('sharing that was stopped while offline ends on the next connection', async () => {
    const { moods, ended } = create();
    moods.set('a', 'b', 's1', 'smile');
    assert.equal(moods.stop('a', 'b', 's2'), false, 'another device, while the first one shares');
    moods.disconnected('s1');
    assert.equal(moods.stop('a', 'b', 's2'), true);
    moods.joined('a', 'b', 's2');
    assert.equal(moods.get('a', 'b'), null);
    assert.deepEqual(ended, ['a>b']);
});

test('a new expression calls off an end that was waiting', async () => {
    const { moods, ended } = create();
    moods.set('a', 'b', 's1', 'smile');
    moods.left('a', 'b', 's1');
    moods.set('a', 'b', 's1', 'sad');
    await sleep(60);
    assert.equal(moods.get('a', 'b'), 'sad');
    assert.deepEqual(ended, []);
});

test('friends are kept apart and one end is told once', async () => {
    const { moods, ended } = create();
    moods.set('a', 'b', 's1', 'smile');
    moods.set('a', 'c', 's1', 'sad');
    moods.set('b', 'a', 's9', 'angry');
    moods.left('a', 'b', 's1');
    moods.left('a', 'b', 's1');
    moods.left('b', 'a', 's1');
    await sleep(60);
    assert.deepEqual(ended, ['a>b']);
    moods.away('s1');
    await sleep(60);
    assert.deepEqual(ended, ['a>b', 'a>c']);
    assert.equal(moods.get('b', 'a'), 'angry');
    assert.equal(moods.stop('b', 'a', 's9'), true);
    assert.equal(moods.stop('b', 'a', 's9'), false);
    assert.deepEqual(ended, ['a>b', 'a>c', 'b>a']);
});
