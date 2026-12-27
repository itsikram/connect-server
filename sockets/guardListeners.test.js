const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { guardListeners } = require('./guardListeners');
const presence = require('./presence');

const quiet = async (run) => {
    const original = console.error;
    const lines = [];
    console.error = (...args) => lines.push(args.join(' '));
    try { await run(); } finally { console.error = original; }
    return lines;
};

test('a listener that throws or rejects is logged, not fatal', async () => {
    const socket = guardListeners(new EventEmitter());
    socket.on('bad', () => { throw new Error('boom'); });
    socket.on('badLater', async () => { throw new Error('later'); });
    const lines = await quiet(async () => {
        socket.emit('bad');
        socket.emit('badLater');
        await new Promise((resolve) => setImmediate(resolve));
    });
    assert.equal(lines.length, 2);
});

test('listeners still get their arguments, and off() and once() still work', () => {
    const socket = guardListeners(new EventEmitter());
    const seen = [];
    const listener = (...args) => seen.push(args);
    socket.on('event', listener);
    socket.emit('event', 1, 'two');
    socket.off('event', listener);
    socket.emit('event', 3);
    socket.once('single', listener);
    socket.emit('single', 'a');
    socket.emit('single', 'b');
    assert.deepEqual(seen, [[1, 'two'], ['a']]);
});

test('a malformed presence event from an anonymous socket does no harm', async () => {
    const socket = guardListeners(Object.assign(new EventEmitter(), { id: 's1', data: {}, join() {}, leave() {} }));
    presence.attachSocket({ to: () => ({ emit() {} }) }, socket, null);
    const lines = await quiet(() => socket.emit('presence:unsubscribe', [{ toString: 1 }]));
    assert.equal(lines.length, 1);
});
