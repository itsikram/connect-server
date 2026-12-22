// A person's stored position (Profile.lastLocation) is left out of every
// profile read that does not ask for it by name. This looks at the query the
// database client hands to its engine, so it needs no database.
// Run: node --test config/prismaLocationOmit.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

// Nowhere to connect to, whatever the machine's own settings are.
Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'none', DB_USER: 'none', DB_PASSWORD: '' });

const { prisma } = require('./prisma');
const { PRIVATE_OMIT, GRAPH_INCLUDE, CONNECT_PUBLIC_SELECT, USER_PUBLIC_SELECT } = require('../utils/profileGraph');

// Catch each query on its way to the engine: nothing leaves this process.
const sent = [];
const engine = prisma._engine;
assert.equal(typeof engine?.request, 'function', 'this test reads the query the client gives its engine (prisma._engine.request)');
engine.request = async (query) => {
    sent.push(query);
    return { data: {} };
};
engine.requestBatch = async (queries) => {
    sent.push(...queries);
    return queries.map(() => ({ data: {} }));
};

/** What the query asks the database to return ("selection" of the one query `run` makes). */
const selectionOf = async (run) => {
    sent.length = 0;
    await run().catch(() => {}); // the empty answer above is not a real result
    assert.equal(sent.length, 1, 'one query was made');
    return sent[0].query.selection;
};

test('a whole profile row comes without the position', async () => {
    const selection = await selectionOf(() => prisma.profile.findMany());
    assert.equal(selection.$scalars, true);
    assert.equal(selection.lastLocation, false);
});

test('the profile loaded for profile pages comes without it, and so do the connects listed in it', async () => {
    const selection = await selectionOf(() =>
        prisma.profile.findFirst({
            where: { id: 'x' },
            omit: PRIVATE_OMIT,
            include: {
                ...GRAPH_INCLUDE,
                connects: { select: { connect: true, connectDoc: { select: { ...CONNECT_PUBLIC_SELECT, userDoc: { select: USER_PUBLIC_SELECT } } } } },
            },
        }),
    );
    assert.equal(selection.lastLocation, false);
    assert.equal(selection.deviceTokens, false, 'the push fields are still left out too');
    const connect = selection.connects.selection.connectDoc.selection;
    assert.equal(connect.fullName, true);
    assert.ok(!connect.lastLocation, 'a listed connect has no position');
});

test('the shared profile selects do not name the position', () => {
    assert.equal('lastLocation' in CONNECT_PUBLIC_SELECT, false);
    assert.equal('lastLocation' in USER_PUBLIC_SELECT, false);
});

test('a profile loaded with something else (a post author, a connect) comes without it', async () => {
    const post = await selectionOf(() => prisma.post.findMany({ include: { authorDoc: true } }));
    assert.equal(post.authorDoc.selection.lastLocation, false);
    const edge = await selectionOf(() => prisma.profileConnect.findMany({ include: { connectDoc: true, profileDoc: true } }));
    assert.equal(edge.connectDoc.selection.lastLocation, false);
    assert.equal(edge.profileDoc.selection.lastLocation, false);
});

test('a saved profile is returned without it', async () => {
    const selection = await selectionOf(() => prisma.profile.update({ where: { id: 'x' }, data: { bio: 'hello' } }));
    assert.equal(selection.lastLocation, false);
});

test('code that names the position still gets it', async () => {
    const selected = await selectionOf(() => prisma.profile.findMany({ select: { id: true, lastLocation: true } }));
    assert.deepEqual(selected, { id: true, lastLocation: true });
    const kept = await selectionOf(() => prisma.profile.findFirst({ omit: { lastLocation: false } }));
    assert.equal(kept.lastLocation, true);
});
