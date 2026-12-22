// People nearby: who is told about whom, and when.
// Run: node --test utils/nearbyPeople.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { createNearby, readPosition, distanceM, RADIUS_M, FRESH_MS, COOLDOWN_MS, DAILY_MAX } = require('./nearbyPeople');

// Dhaka. One degree of latitude is 111.32 km, so 0.001 is about 111 m.
const BASE = { lat: 23.8103, lon: 90.4125 };
const at = (metresNorth, acc = 20) => ({ lat: BASE.lat + metresNorth / 111320, lon: BASE.lon, acc });

const world = ({ modes = {}, known = {}, listening = null } = {}) => {
    const state = {
        time: 1_700_000_000_000,
        emitted: [],
        seen: new Map(),
        modes: { a: 'on', b: 'on', c: 'on', d: 'on', ...modes },
    };
    const seenOf = (id) => {
        if (!state.seen.has(id)) state.seen.set(id, new Set());
        return state.seen.get(id);
    };
    const engine = createNearby({
        now: () => state.time,
        store: {
            getMode: async (id) => state.modes[id] || 'ask',
            seenBy: async (id) => seenOf(id),
            markSeen: async (viewer, id) => {
                seenOf(viewer).add(id);
                return true;
            },
        },
        knownTo: async (id) => new Set(known[id] || []),
        cardFor: async (viewer, id) => ({ _id: id, fullName: `User ${id}`, username: id, profilePic: '', mutualConnects: 0 }),
        emit: (to, event, payload) => {
            if (listening && !listening.has(to)) return false;
            state.emitted.push({ to, event, payload });
            return true;
        },
    });
    return { engine, state };
};

test('positions: needs lat, lon and accuracy, in range', () => {
    assert.deepEqual(readPosition({ lat: '23.81', lon: 90.41, acc: 12 }), { lat: 23.81, lon: 90.41, acc: 12 });
    assert.equal(readPosition({ lat: 23.81, lon: 90.41 }), null);
    assert.equal(readPosition({ lat: 95, lon: 90, acc: 5 }), null);
    assert.equal(readPosition({ lat: 0, lon: 0, acc: 5 }), null);
    assert.equal(readPosition({ lat: 'x', lon: 90, acc: 5 }), null);
    assert.equal(readPosition(null), null);
    assert.ok(Math.abs(distanceM(at(0), at(100)) - 100) < 1);
});

test('two strangers close to each other are each told about the other', async () => {
    const { engine, state } = world();
    assert.deepEqual(await engine.here('a', at(0)), { mode: 'on', person: null });
    const reply = await engine.here('b', at(120));
    assert.equal(reply.person._id, 'a');
    assert.equal(state.emitted.length, 1);
    assert.equal(state.emitted[0].to, 'a');
    assert.equal(state.emitted[0].event, 'nearby:person');
    assert.equal(state.emitted[0].payload.person._id, 'b');
});

test('what is sent says nothing about where the person is', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    const reply = await engine.here('b', at(50));
    const text = JSON.stringify([reply, state.emitted]);
    for (const word of ['lat', 'lon', 'distance', 'acc', '23.81', '90.41']) {
        assert.equal(text.includes(word), false, `"${word}" must not be sent`);
    }
});

test('farther than the radius: nothing', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    assert.equal((await engine.here('b', at(RADIUS_M + 60))).person, null);
    assert.equal(state.emitted.length, 0);
});

test('people on the other side of a grid line are still found', async () => {
    const { engine } = world();
    // East-west, so the pair straddles longitude cells.
    await engine.here('a', { lat: 23.8103, lon: 90.4149999, acc: 10 });
    const reply = await engine.here('b', { lat: 23.8103, lon: 90.4150001, acc: 10 });
    assert.equal(reply.person._id, 'a');
});

test('connects, requests and blocked people are not "unknown"', async () => {
    const { engine, state } = world({ known: { a: ['b'], b: ['a'] } });
    await engine.here('a', at(0));
    assert.equal((await engine.here('b', at(30))).person, null);
    assert.equal(state.emitted.length, 0);
    // A real stranger at the same spot is still announced.
    assert.equal((await engine.here('c', at(40))).person._id, 'b');
});

test('someone who has the feature off or was never asked is not seen and sees nobody', async () => {
    const { engine, state } = world({ modes: { b: 'off', c: 'ask' } });
    await engine.here('a', at(0));
    assert.deepEqual(await engine.here('b', at(10)), { mode: 'off', person: null });
    assert.deepEqual(await engine.here('c', at(10)), { mode: 'ask', person: null });
    assert.equal(state.emitted.length, 0);
    assert.equal(engine._live.has('b'), false);
    assert.equal(engine._live.has('c'), false);
    // And nobody arriving later is told about them.
    assert.equal((await engine.here('d', at(20))).person._id, 'a');
});

test('turning it off removes the person at once', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    state.modes.a = 'off';
    engine.leave('a');
    assert.equal((await engine.here('b', at(10))).person, null);
});

test('a rough position (city level) is ignored and replaces nothing', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    const reply = await engine.here('b', at(10, 3000));
    assert.equal(reply.person, null);
    assert.equal(reply.reason, 'imprecise');
    assert.equal(engine._live.has('b'), false);
    assert.equal(state.emitted.length, 0);
});

test('an old position no longer counts', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    state.time += FRESH_MS + 1000;
    assert.equal((await engine.here('b', at(10))).person, null);
});

test('once the popup was shown, that person never pops up again', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    assert.equal((await engine.here('b', at(10))).person._id, 'a');
    // Not confirmed yet: offered again.
    assert.equal((await engine.here('b', at(10))).person._id, 'a');
    await engine.seen('b', 'a');
    state.time += COOLDOWN_MS + 1000;
    await engine.here('a', at(0));
    assert.equal((await engine.here('b', at(10))).person, null);
    // "a" has not seen "b" yet and is still offered them.
    assert.equal((await engine.here('a', at(0))).person._id, 'b');
});

test('after a popup the next one waits', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    await engine.here('c', at(5));
    assert.equal((await engine.here('b', at(10))).person._id, 'c');
    await engine.seen('b', 'c');
    assert.equal((await engine.here('b', at(10))).person, null);
    state.time += COOLDOWN_MS + 1000;
    await engine.here('a', at(0));
    assert.equal((await engine.here('b', at(10))).person._id, 'a');
});

test('no more than the daily number of popups', async () => {
    const ids = Array.from({ length: DAILY_MAX + 2 }, (_, i) => `p${i}`);
    const modes = Object.fromEntries(ids.map((id) => [id, 'on']));
    const { engine, state } = world({ modes });
    let shown = 0;
    for (const id of ids) {
        state.time += COOLDOWN_MS + 1000;
        await engine.here(id, at(5));
        const reply = await engine.here('a', at(0));
        if (reply.person) {
            shown += 1;
            await engine.seen('a', reply.person._id);
        }
    }
    assert.equal(shown, DAILY_MAX);
});

test('a person who is not connected right now is told on their next report', async () => {
    const listening = new Set(['b']);
    const { engine, state } = world({ listening });
    await engine.here('a', at(0));
    await engine.here('b', at(10));
    assert.equal(state.emitted.length, 0);
    assert.equal((await engine.here('a', at(0))).person._id, 'b');
});

test('the people already there are not told again and again', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    await engine.here('b', at(10));
    await engine.here('b', at(11));
    await engine.here('b', at(12));
    assert.equal(state.emitted.filter((e) => e.to === 'a').length, 1);
});

test('jumping across the map hides you for a while', async () => {
    const { engine, state } = world();
    await engine.here('b', { lat: 22.3569, lon: 91.7832, acc: 10 }); // Chattogram
    await engine.here('a', at(0));
    state.time += 10 * 1000;
    // 10 seconds later "a" claims to be 200 km away, next to "b".
    const reply = await engine.here('a', { lat: 22.357, lon: 91.7832, acc: 10 });
    assert.equal(reply.person, null);
    assert.equal(state.emitted.length, 0);
    // "b" reporting again does not find the jumper either.
    assert.equal((await engine.here('b', { lat: 22.3569, lon: 91.7832, acc: 10 })).person, null);
});

test('walking and driving are not jumps', async () => {
    const { engine, state } = world();
    await engine.here('a', at(0));
    state.time += 60 * 1000;
    await engine.here('a', at(1500)); // 90 km/h
    assert.equal(engine._suspectUntil.has('a'), false);
});
