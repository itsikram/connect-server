// node --test utils/hiddenChats.test.js
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// The helper only needs the database for hideChat / hiddenChatsOf; give it a
// stand-in so the list rule can be tested alone.
const calls = [];
let rows = [];
let failQuery = false;
const realLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (request === './db' && parent && /hiddenChats\.js$/.test(parent.filename)) {
        return {
            prisma: {
                $executeRawUnsafe: async (...args) => {
                    calls.push(args);
                    return 1;
                },
                $queryRawUnsafe: async () => {
                    if (failQuery) throw new Error('db down');
                    return rows;
                },
            },
        };
    }
    if (request === './cache' && parent && /hiddenChats\.js$/.test(parent.filename)) {
        return { invalidateModels: (models) => calls.push(['invalidate', models]) };
    }
    return realLoad.apply(this, arguments);
};
const { hideChat, hiddenChatsOf, withoutHidden } = require('./hiddenChats');
Module._load = realLoad;

const row = (id, { message, request } = {}) => ({
    person: { _id: id },
    messages: message ? [{ timestamp: new Date(message).toISOString() }] : [],
    ...(request ? { request: { kind: 'received', at: new Date(request).toISOString() } } : {}),
});

test('nobody hidden: the list is returned as it is', () => {
    const list = [row('a'), row('b', { message: 1000 })];
    assert.strictEqual(withoutHidden(list, new Map()), list);
});

test('a removed connect with no messages stays out', () => {
    const list = [row('a'), row('b')];
    assert.deepStrictEqual(withoutHidden(list, new Map([['a', 5000]])).map((c) => c.person._id), ['b']);
});

test('a message after the removal brings the row back', () => {
    const list = [row('a', { message: 6000 }), row('b', { message: 4000 })];
    const out = withoutHidden(list, new Map([['a', 5000], ['b', 5000]]));
    assert.deepStrictEqual(out.map((c) => c.person._id), ['a']);
});

test('a message of exactly the removal moment does not bring it back', () => {
    assert.deepStrictEqual(withoutHidden([row('a', { message: 5000 })], new Map([['a', 5000]])), []);
});

test('a connect request after the removal brings the row back', () => {
    const list = [row('a', { request: 7000 }), row('b', { request: 3000 })];
    const out = withoutHidden(list, new Map([['a', 5000], ['b', 5000]]));
    assert.deepStrictEqual(out.map((c) => c.person._id), ['a']);
});

test('only the named person is left out', () => {
    const list = [row('a'), row('b'), row('c', { message: 100 })];
    const out = withoutHidden(list, new Map([['b', 5000]]));
    assert.deepStrictEqual(out.map((c) => c.person._id), ['a', 'c']);
});

test('hideChat saves the moment as a number and drops saved chat lists', async () => {
    calls.length = 0;
    const at = await hideChat('me', 'peer', 1234);
    assert.strictEqual(at, 1234);
    const insert = calls.find((c) => /INSERT INTO `hiddenchats`/.test(c[0]));
    assert.deepStrictEqual(insert.slice(1), ['me', 'peer', 1234]);
    assert.deepStrictEqual(calls[calls.length - 1], ['invalidate', ['Message']]);
});

test('hideChat refuses a missing person or oneself', async () => {
    await assert.rejects(() => hideChat('me', ''));
    await assert.rejects(() => hideChat('', 'peer'));
    await assert.rejects(() => hideChat('me', 'me'));
});

test('hiddenChatsOf maps peers to numbers, also from BIGINT values', async () => {
    rows = [{ peer: 'a', hiddenAt: 5000n }, { peer: 'b', hiddenAt: 7000 }];
    const hidden = await hiddenChatsOf('me');
    assert.deepStrictEqual([...hidden.entries()], [['a', 5000], ['b', 7000]]);
});

test('a failed lookup hides nobody', async () => {
    failQuery = true;
    const hidden = await hiddenChatsOf('me');
    failQuery = false;
    assert.strictEqual(hidden.size, 0);
});
