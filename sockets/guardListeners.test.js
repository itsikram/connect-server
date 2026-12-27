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

test('an anonymous socket takes no part in presence', async () => {
    const socket = guardListeners(Object.assign(new EventEmitter(), { id: 's1', data: {}, join() {}, leave() {} }));
    presence.attachSocket({ to: () => ({ emit() {} }) }, socket, null);
    assert.deepEqual(socket.eventNames(), []);
});

test('a flood from one socket is dropped, its goodbye never is', () => {
    let time = 100000;
    const socket = guardListeners(new EventEmitter(), { now: () => time });
    const seen = { move: 0, disconnect: 0 };
    socket.on('move', () => { seen.move += 1; });
    socket.on('disconnect', () => { seen.disconnect += 1; });
    const warn = console.warn;
    console.warn = () => {};
    try { for (let i = 0; i < 3000; i += 1) socket.emit('move'); } finally { console.warn = warn; }
    socket.emit('disconnect');
    assert.deepEqual(seen, { move: 1000, disconnect: 1 });
    time += 11000;
    socket.emit('move');
    assert.equal(seen.move, 1001);
});
