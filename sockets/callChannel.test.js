const test = require('node:test');
const assert = require('node:assert/strict');
const { isChannelOf, isInChannel } = require('./callChannel');

const ANNA = 'a1'.repeat(12);
const BEN = 'b2'.repeat(12);
const EVE = 'e5'.repeat(12);

test('the channel names of every app version belong to their two people', () => {
    for (const name of [`${ANNA}-${BEN}-mgx1k2`, `${BEN}-${ANNA}-mgx1k2`, `${ANNA}-${BEN}`]) {
        assert.equal(isChannelOf(name, ANNA, BEN), true);
        assert.equal(isChannelOf(name, BEN, ANNA), true);
        assert.equal(isChannelOf(name, ANNA, EVE), false);
        assert.equal(isInChannel(name, ANNA), true);
        assert.equal(isInChannel(name, BEN), true);
        assert.equal(isInChannel(name, EVE), false);
    }
    assert.equal(isInChannel(`${ANNA}_${BEN}`, BEN), true); // live voice of older apps
    assert.equal(isInChannel(`${ANNA}_${BEN}`, EVE), false);
});

test('somebody else at the end of a name does not count', () => {
    const name = `${ANNA}-${BEN}-${EVE.slice(0, 10)}`;
    assert.equal(isInChannel(name, EVE), false);
    assert.equal(isChannelOf(`${ANNA}-${BEN}x`, ANNA, BEN), false);
    assert.equal(isChannelOf(`x${ANNA}-${BEN}`, ANNA, BEN), false);
});

test('anything that is not the name of a call is refused', () => {
    for (const name of [undefined, null, '', 5, {}, { toString: 1 }, [ANNA, BEN], 'radio', ANNA, `${ANNA}-`, `${ANNA}-${BEN}-${'x'.repeat(20)}`]) {
        assert.equal(isChannelOf(name, ANNA, BEN), false);
        assert.equal(isInChannel(name, ANNA), false);
    }
    assert.equal(isChannelOf(`${ANNA}-presence:x`, ANNA, 'presence:x'), false);
    assert.equal(isChannelOf(`${ANNA}-${BEN}`, ANNA, { toString: 1 }), false);
    assert.equal(isInChannel(`${ANNA}-${BEN}`, undefined), false);
});
