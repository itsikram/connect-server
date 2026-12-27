// Who may bump whom, and how often. Database and pushes stubbed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const stub = (file, exports) => {
    const resolved = require.resolve(path.join(__dirname, file));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const id = (n) => String(n).padStart(24, 'a');
const ME = id(1);
const FRIEND = id(2);
const STRANGER = id(3);
const connects = new Set();
const connectBoth = (a, b) => connects.add(`${a}:${b}`).add(`${b}:${a}`);
connectBoth(ME, FRIEND);
const blocks = new Set();
let away = false;
const pushes = [];
stub('./db', {
    isValidId: (value) => typeof value === 'string' && /^[0-9a-f]{24}$/.test(value),
    prisma: {
        profile: { findUnique: async ({ where }) => ({ id: where.id, fullName: 'Name', profilePic: '' }) },
        profileConnect: {
            count: async ({ where }) => {
                if (away) throw new Error('the database is away');
                return connects.has(`${where.profile}:${where.connect}`) ? 1 : 0;
            },
        },
        block: { count: async ({ where }) => where.OR.filter((row) => blocks.has(`${row.profile}:${row.blocked}`)).length },
    },
});
stub('./pushNotifications', { sendPushToProfile: async (to) => { pushes.push(to); } });
stub('./webPush', { sendWebPushToProfile: async () => {} });
const { sendBump } = require('./sendBump');

const sent = [];
const io = { sockets: { adapter: { rooms: new Map() } }, to: (room) => ({ emit: (event) => sent.push([room, event]) }) };
const bump = (to, from = ME) => sendBump(io, { connectProfile: to, myProfile: from });

test('a connect feels it once, also when it is sent many times at once', async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => bump(FRIEND)));
    assert.deepEqual(answers, [{ ok: true }, ...Array(4).fill({ ok: true, skipped: true })]);
    assert.deepEqual(sent.splice(0), [[FRIEND, 'bumpUser']]);
    assert.deepEqual(pushes.splice(0), [FRIEND]);
});

test('nobody else: strangers, names of rooms, across a block, or when it can not be checked', async () => {
    for (const to of [STRANGER, `presence:${FRIEND}`, `user_${FRIEND}`, '', null, undefined, 5, { toString: 1 }, [FRIEND], ME]) assert.equal((await bump(to)).ok, false);
    for (const [n, block] of [[4, (a, b) => `${a}:${b}`], [5, (a, b) => `${b}:${a}`]]) {
        connectBoth(ME, id(n));
        blocks.add(block(ME, id(n)));
        assert.deepEqual(await bump(id(n)), { ok: false, reason: 'not_connected' });
    }
    connectBoth(ME, id(6));
    away = true;
    await assert.rejects(bump(id(6)));
    away = false;
    assert.deepEqual([sent, pushes], [[], []]);
});

test('twenty a minute to all people together', async () => {
    const from = id(7);
    const friends = Array.from({ length: 25 }, (_, n) => id(100 + n));
    friends.forEach((friend) => connectBoth(from, friend));
    const answers = await Promise.all(friends.map((friend) => bump(friend, from)));
    assert.equal(answers.filter(({ ok }) => ok).length, 20);
    assert.deepEqual(answers.at(-1), { ok: false, reason: 'too_many' });
});
