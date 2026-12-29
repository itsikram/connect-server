// Who is given a person's stored position (Profile.lastLocation).
// The real handlers run against an in-memory database; each test looks at
// the answer as the client would receive it.
// Run: node --test utils/locationPrivacy.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { prisma } = require('./db');
const { useDb, matches } = require('../services/feed/testDb');
const { viewableLocationIds, locationAudienceIds, attachVisibleLocations } = require('./locationPrivacy');
const { getNearbyProfiles, profileGet, profilePost } = require('../controllers/profileController');
const { getProfileConnect } = require('../controllers/relationshipController');
const { getConnectsNearby, getConnectsLocationRaw, getConnectLocation, shareLocation } = require('../controllers/locationController');
const { getChatConnectsList, getConnectDetailsForChat } = require('../controllers/chatLocationController');

// ── the people ──────────────────────────────────────────────────────────
const idOf = (n) => String(n).padStart(24, 'a');
const [ME, FRIEND, FAR_FRIEND, QUIET, I_BLOCKED, BLOCKED_ME, STRANGER, ONE_SIDED, OFFICIAL] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(idOf);
// Every position is different, so a position found in an answer names its owner.
const PLACES = {
    [ME]: [23.7801, 90.4001],
    [FRIEND]: [23.7811, 90.4111], // about 1 km from me
    [FAR_FRIEND]: [26.5131, 88.7131], // about 350 km from me
    [QUIET]: [23.7841, 90.4141],
    [I_BLOCKED]: [23.7851, 90.4151],
    [BLOCKED_ME]: [23.7861, 90.4161],
    [STRANGER]: [23.7871, 90.4171],
    [ONE_SIDED]: [23.7881, 90.4181],
    [OFFICIAL]: [23.7891, 90.4191],
};
const NAMES = {
    [ME]: 'Me', [FRIEND]: 'Friend', [FAR_FRIEND]: 'Farfriend', [QUIET]: 'Quiet', [I_BLOCKED]: 'Iblocked',
    [BLOCKED_ME]: 'Blockedme', [STRANGER]: 'Stranger', [ONE_SIDED]: 'Onesided', [OFFICIAL]: 'Official',
};
const EVERYONE = Object.keys(PLACES);
const SEEN_AT = 1766400000000;

const person = (id) => ({
    id,
    fullName: NAMES[id],
    displayName: NAMES[id],
    username: NAMES[id].toLowerCase(),
    profilePic: `${NAMES[id]}.jpg`,
    bio: `${NAMES[id]} bio`,
    isOfficial: id === OFFICIAL,
    isActive: true,
    lastActive: new Date(SEEN_AT),
    presentAddress: `${NAMES[id]} road`,
    user: `u${id}`,
    deviceTokens: ['push-token'],
    lastLocation: { latitude: PLACES[id][0], longitude: PLACES[id][1], timestamp: SEEN_AT },
});
const both = (a, b) => [{ profile: a, connect: b }, { profile: b, connect: a }];

/**
 * Me and everyone around me:
 *   Friend, Farfriend   connects who share their location (nothing changed)
 *   Quiet               a connect who turned "share my location" off
 *   Iblocked            a connect I blocked
 *   Blockedme           a connect who blocked me
 *   Stranger            not a connect
 *   Onesided            in my list, I am not in theirs
 *   Official            the official account, connected with everybody
 */
const world = () => ({
    profiles: EVERYONE.map(person),
    connects: [
        ...both(ME, FRIEND),
        ...both(ME, FAR_FRIEND),
        ...both(ME, QUIET),
        ...both(ME, I_BLOCKED),
        ...both(ME, BLOCKED_ME),
        { profile: ME, connect: ONE_SIDED },
        ...EVERYONE.filter((id) => id !== OFFICIAL).flatMap((id) => both(id, OFFICIAL)),
    ],
    blocks: [
        { profile: ME, blocked: I_BLOCKED },
        { profile: BLOCKED_ME, blocked: ME },
    ],
    settings: [
        { profile: QUIET, isShareLocation: false },
        { profile: FRIEND, isShareLocation: true },
    ],
});

// ── the database stand-in ───────────────────────────────────────────────
// Answers like the real client: only what was asked for, and a profile's
// position only when the query names it (config/prismaLocationOmit.test.js
// checks that the real client is set up that way).
const db = (data = world()) => {
    const tables = useDb(data);
    const profiles = tables.profile.rows;
    const edges = tables.profileConnect.rows;
    const profileRow = (id) => profiles.find((row) => row.id === id) || null;
    const edgeRelations = { profileDoc: (edge) => profileRow(edge.profile), connectDoc: (edge) => profileRow(edge.connect) };
    const nested = (wanted) => (wanted === true ? {} : wanted);

    const shapeEdge = (edge, args) => {
        if (!args.select) return { ...edge };
        const out = {};
        if (args.select.connect) out.connect = edge.connect;
        if (args.select.profile) out.profile = edge.profile;
        if (args.select.connectDoc) out.connectDoc = shapeProfile(profileRow(edge.connect), nested(args.select.connectDoc));
        return out;
    };
    const joined = {
        userDoc: (row, args) => {
            const user = { id: row.user, firstName: row.fullName, surname: 'Test', email: `${row.username}@example.com`, gender: 'other', profile: row.id };
            return args.select ? Object.fromEntries(Object.keys(args.select).filter((key) => args.select[key] && key in user).map((key) => [key, user[key]])) : user;
        },
        connects: (row, args) =>
            edges.filter((edge) => edge.profile === row.id && matches(edge, args.where, edgeRelations)).map((edge) => shapeEdge(edge, args)),
        connectReqs: () => [],
        following: () => [],
        followers: () => [],
        blockedUsers: (row) => tables.block.rows.filter((block) => block.profile === row.id).map((block) => ({ blocked: block.blocked })),
    };
    function shapeProfile(row, args = {}) {
        if (!row) return null;
        const out = {};
        if (args.select) {
            for (const [key, wanted] of Object.entries(args.select)) {
                if (!wanted || key === '_id') continue;
                if (joined[key]) out[key] = joined[key](row, nested(wanted));
                else if (key in row) out[key] = row[key];
            }
        } else {
            for (const [key, value] of Object.entries(row)) {
                if (args.omit?.[key] === true) continue;
                if (key === 'lastLocation' && args.omit?.lastLocation !== false) continue;
                out[key] = value;
            }
            for (const [key, wanted] of Object.entries(args.include || {})) {
                if (wanted) out[key] = joined[key](row, nested(wanted));
            }
        }
        if ('id' in out) out._id = out.id;
        return out;
    }

    const findMany = async (args = {}) => profiles.filter((row) => matches(row, args.where)).map((row) => shapeProfile(row, args));
    Object.assign(tables.profile, {
        findMany,
        findFirst: async (args) => (await findMany(args))[0] || null,
        findUnique: async (args) => (await findMany(args))[0] || null,
        update: async ({ where, data, select, omit }) => {
            const row = profiles.find((item) => matches(item, where));
            if (!row) throw new Error('no profile to update');
            Object.assign(row, data);
            return shapeProfile(row, { select, omit });
        },
    });
    tables.profileConnect.findMany = async (args = {}) =>
        edges.filter((edge) => matches(edge, args.where, edgeRelations)).map((edge) => shapeEdge(edge, args));
    return tables;
};

/** Calls a handler as `viewer`; the answer is what would go over the wire. */
const call = async (handler, viewer, { query = {}, body = {}, params = {} } = {}) => {
    const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(data) { this.body = data; return this; },
    };
    const req = { query, body, params, headers: {}, profile: viewer ? { _id: viewer, id: viewer } : undefined, app: { get: () => null } };
    await handler(req, res, (error) => { throw error; });
    return { code: res.code, body: res.body === undefined ? undefined : JSON.parse(JSON.stringify(res.body)) };
};

/** Ids of the people whose position (either number of it) is somewhere in `answer`. */
const placesIn = (answer) => {
    const text = JSON.stringify(answer);
    return EVERYONE.filter((id) => PLACES[id].some((number) => text.includes(String(number))));
};
const named = (ids) => ids.map((id) => NAMES[id]).sort();
const here = (id) => ({ latitude: String(PLACES[id][0]), longitude: String(PLACES[id][1]) });
const stored = (id) => ({ latitude: PLACES[id][0], longitude: PLACES[id][1], timestamp: SEEN_AT });

const HIDDEN_FROM_ME = [QUIET, I_BLOCKED, BLOCKED_ME, STRANGER, ONE_SIDED, OFFICIAL];

// ── the rule ────────────────────────────────────────────────────────────
test('rule: my own position, and that of connects who share it', async () => {
    db();
    const seen = await viewableLocationIds(ME, EVERYONE);
    assert.deepEqual(named([...seen]), named([ME, FRIEND, FAR_FRIEND]));
});

test('rule: sharing turned off hides a connect, and turning it on shows them again', async () => {
    const tables = db();
    assert.equal((await viewableLocationIds(ME, [QUIET])).has(QUIET), false);
    tables.setting.rows.find((row) => row.profile === QUIET).isShareLocation = true;
    assert.equal((await viewableLocationIds(ME, [QUIET])).has(QUIET), true);
    tables.setting.rows.find((row) => row.profile === FRIEND).isShareLocation = false;
    assert.equal((await viewableLocationIds(ME, [FRIEND])).has(FRIEND), false);
});

test('rule: a block hides both people from each other', async () => {
    db();
    assert.deepEqual([...(await viewableLocationIds(ME, [I_BLOCKED, BLOCKED_ME]))], []);
    assert.deepEqual([...(await viewableLocationIds(I_BLOCKED, [ME]))], []);
    assert.deepEqual([...(await viewableLocationIds(BLOCKED_ME, [ME]))], []);
});

test('rule: a stranger sees nobody, and a one-sided connect is not a connect', async () => {
    db();
    assert.deepEqual(named([...(await viewableLocationIds(STRANGER, EVERYONE))]), ['Stranger']);
    assert.deepEqual([...(await viewableLocationIds(ME, [ONE_SIDED]))], []);
    assert.deepEqual([...(await viewableLocationIds(ONE_SIDED, [ME]))], []);
});

test('rule: the official account, connected with everybody, sees nobody and is seen by nobody', async () => {
    db();
    assert.deepEqual(named([...(await viewableLocationIds(OFFICIAL, EVERYONE))]), ['Official']);
    assert.equal((await viewableLocationIds(ME, [OFFICIAL])).has(OFFICIAL), false);
});

test('rule: nobody signed in sees nothing, and rows lose a position they must not carry', async () => {
    db();
    assert.equal((await viewableLocationIds(null, EVERYONE)).size, 0);
    const rows = [QUIET, FRIEND].map((id) => ({ id, lastLocation: stored(id) }));
    await attachVisibleLocations(STRANGER, rows);
    assert.deepEqual(rows, [{ id: QUIET }, { id: FRIEND }]);
    await attachVisibleLocations(ME, rows);
    assert.deepEqual(rows, [{ id: QUIET }, { id: FRIEND, lastLocation: stored(FRIEND) }]);
});

// ── GET /api/profile/nearby ─────────────────────────────────────────────
test('nearby: the map gets my sharing connects, in the shape the website reads', async () => {
    db();
    const { code, body } = await call(getNearbyProfiles, ME, { query: { ...here(ME), radius: '50', profileId: ME } });
    assert.equal(code, 200);
    assert.equal(body.success, true);
    assert.equal(body.count, 1);
    assert.deepEqual(body.profiles, [
        {
            _id: FRIEND,
            fullName: 'Friend',
            displayName: 'Friend',
            profilePic: 'Friend.jpg',
            username: 'friend',
            bio: 'Friend bio',
            lastLocation: stored(FRIEND),
            distance: body.profiles[0].distance,
            isConnect: true,
        },
    ]);
    assert.ok(body.profiles[0].distance > 0.5 && body.profiles[0].distance < 2, 'about 1 km');
});

test('nearby: sharing off, a block, a stranger, the official account are never in the answer, whatever the radius', async () => {
    db();
    for (const radius of ['0.5', '50', '20000']) {
        const { body } = await call(getNearbyProfiles, ME, { query: { ...here(STRANGER), radius } });
        const ids = body.profiles.map((profile) => profile._id);
        for (const id of HIDDEN_FROM_ME) {
            assert.equal(ids.includes(id), false, `${NAMES[id]} is listed (radius ${radius})`);
        }
        assert.deepEqual(named(placesIn(body).filter((id) => HIDDEN_FROM_ME.includes(id))), [], `radius ${radius}`);
    }
    const { body: wide } = await call(getNearbyProfiles, ME, { query: { ...here(ME), radius: '20000' } });
    assert.deepEqual(wide.profiles.map((profile) => profile.fullName), ['Friend', 'Farfriend']);
});

test('nearby: a stranger scanning any point gets nobody, and cannot ask as somebody else', async () => {
    db();
    for (const centre of EVERYONE) {
        const { code, body } = await call(getNearbyProfiles, STRANGER, { query: { ...here(centre), radius: '20000', profileId: ME } });
        assert.equal(code, 200);
        assert.deepEqual(body, { success: true, count: 0, profiles: [] });
    }
});

test('nearby: a blocked pair never see each other', async () => {
    db();
    for (const [viewer, other] of [[I_BLOCKED, ME], [BLOCKED_ME, ME], [ME, I_BLOCKED], [ME, BLOCKED_ME]]) {
        const { body } = await call(getNearbyProfiles, viewer, { query: { ...here(other), radius: '20000' } });
        assert.equal(body.profiles.some((profile) => profile._id === other), false);
        assert.equal(placesIn(body).includes(other), false);
    }
});

test('nearby: a connect who turns sharing off disappears from the map', async () => {
    const tables = db();
    tables.setting.rows.find((row) => row.profile === FRIEND).isShareLocation = false;
    const { body } = await call(getNearbyProfiles, ME, { query: { ...here(ME), radius: '50' } });
    assert.deepEqual(body, { success: true, count: 0, profiles: [] });
});

test('nearby: a bad point is refused', async () => {
    db();
    assert.equal((await call(getNearbyProfiles, ME, { query: {} })).code, 400);
    assert.equal((await call(getNearbyProfiles, ME, { query: { latitude: '123', longitude: '90', radius: '50' } })).code, 400);
    assert.equal((await call(getNearbyProfiles, ME, { query: { ...here(ME), radius: 'far' } })).code, 400);
});

// ── GET and POST /api/profile ───────────────────────────────────────────
const profileAnswers = async (viewer, profileId) => [
    (await call(profileGet, viewer, { query: { profileId } })).body,
    (await call(profileGet, viewer, { query: { profileId, lite: '1' } })).body,
    (await call(profilePost, viewer, { body: { profile: profileId } })).body,
    (await call(profilePost, viewer, { body: { profile: profileId, lite: true } })).body,
];

test('profile: a sharing connect\'s position is there for the chat "User info" panel', async () => {
    db();
    for (const body of await profileAnswers(ME, FRIEND)) {
        assert.equal(body.fullName, 'Friend');
        assert.deepEqual(body.lastLocation, stored(FRIEND));
    }
});

test('profile: no position for sharing off, a block, a stranger or the official account', async () => {
    db();
    for (const id of HIDDEN_FROM_ME) {
        for (const body of await profileAnswers(ME, id)) {
            assert.equal(body.fullName, NAMES[id]);
            assert.equal('lastLocation' in body, false, `${NAMES[id]}'s profile carries a position`);
            assert.equal(placesIn(body).includes(id), false);
        }
    }
});

test('profile: a stranger opening a profile gets no position, of that person or of the connects listed in it', async () => {
    db();
    for (const id of [ME, FRIEND, QUIET]) {
        for (const body of await profileAnswers(STRANGER, id)) {
            assert.equal(body.fullName, NAMES[id]);
            assert.deepEqual(named(placesIn(body)), []);
        }
    }
});

test('profile: my own profile has my position, and my listed connects only what I may see', async () => {
    db();
    const [full, lite] = await profileAnswers(ME, ME);
    assert.deepEqual(full.lastLocation, stored(ME));
    assert.deepEqual(lite.lastLocation, stored(ME));
    const listed = Object.fromEntries(full.connects.map((connect) => [connect.fullName, connect.lastLocation]));
    assert.deepEqual(listed.Friend, stored(FRIEND));
    assert.deepEqual(listed.Farfriend, stored(FAR_FRIEND));
    assert.deepEqual(named(placesIn(full)), named([ME, FRIEND, FAR_FRIEND]));
    assert.ok(!JSON.stringify(full).includes('push-token'));
});

// ── GET /api/connects/getConnects ───────────────────────────────────────
test('connect list: my own list has positions only for connects I may see', async () => {
    db();
    const { body } = await call(getProfileConnect, ME, { query: { profile: ME } });
    assert.deepEqual(named(body.map((connect) => connect._id)), named([FRIEND, FAR_FRIEND, QUIET, I_BLOCKED, BLOCKED_ME, ONE_SIDED, OFFICIAL]));
    assert.deepEqual(named(body.filter((connect) => connect.lastLocation).map((connect) => connect._id)), named([FRIEND, FAR_FRIEND]));
    assert.deepEqual(body.find((connect) => connect._id === FRIEND).lastLocation, stored(FRIEND));
    assert.deepEqual(named(placesIn(body)), named([FRIEND, FAR_FRIEND]));
});

test('connect list: somebody else\'s list gives a stranger no position', async () => {
    db();
    const { body } = await call(getProfileConnect, STRANGER, { query: { profile: ME } });
    assert.ok(body.length > 0);
    assert.deepEqual(named(placesIn(body)), []);
    const single = await call(getProfileConnect, STRANGER, { query: { profile: FRIEND, single: '1' } });
    assert.equal(single.body.fullName, 'Friend');
    assert.deepEqual(named(placesIn(single.body)), []);
    const mine = await call(getProfileConnect, ME, { query: { profile: FRIEND, single: '1' } });
    assert.deepEqual(mine.body.lastLocation, stored(FRIEND));
    const quiet = await call(getProfileConnect, ME, { query: { profile: QUIET, single: '1' } });
    assert.equal('lastLocation' in quiet.body, false);
});

// ── /api/location/... ───────────────────────────────────────────────────
test('location answers: only connects I may see have a distance', async () => {
    db();
    const nearby = await call(getConnectsNearby, ME, { query: { ...here(ME), radius: '20000' } });
    assert.equal(nearby.code, 200);
    assert.deepEqual(nearby.body.details.map((item) => item.name), ['Friend', 'Farfriend']);
    assert.equal(nearby.body.totalConnectsWithLocation, 2);

    const raw = await call(getConnectsLocationRaw, ME, { query: here(ME) });
    assert.deepEqual(named(raw.body.connects.filter((connect) => connect.distance != null).map((connect) => connect.id)), ['Friend']);

    const list = await call(getChatConnectsList, ME, { body: here(ME) });
    assert.deepEqual(named(list.body.connects.filter((connect) => connect.distance).map((connect) => connect.id)), named([FRIEND, FAR_FRIEND]));
    for (const answer of [nearby.body, raw.body, list.body]) {
        assert.deepEqual(named(placesIn(answer).filter((id) => HIDDEN_FROM_ME.includes(id))), []);
    }
});

test('location answers: one connect\'s position is refused for sharing off and for a block', async () => {
    db();
    const friend = await call(getConnectLocation, ME, { params: { connectId: FRIEND } });
    assert.equal(friend.body.connect.hasLocation, true);
    assert.deepEqual(friend.body.connect.location, stored(FRIEND));
    for (const id of [QUIET, I_BLOCKED, BLOCKED_ME]) {
        const { body } = await call(getConnectLocation, ME, { params: { connectId: id } });
        assert.equal(body.connect.hasLocation, false, NAMES[id]);
        assert.deepEqual(named(placesIn(body)), []);
        const details = await call(getConnectDetailsForChat, ME, { params: { connectId: id } });
        // Across a block there are no details at all, not only no position.
        assert.equal(details.body.success, id === QUIET, NAMES[id]);
        assert.deepEqual(named(placesIn(details.body)), []);
    }
    assert.equal((await call(getConnectLocation, ME, { params: { connectId: STRANGER } })).code, 403);
    const details = await call(getConnectDetailsForChat, ME, { params: { connectId: FRIEND } });
    assert.deepEqual(named(placesIn(details.body)), ['Friend']);
});

test('location answers: saving my own position still returns it', async () => {
    const tables = db();
    const { body } = await call(shareLocation, ME, { body: { latitude: 24.5, longitude: 91.5 } });
    assert.equal(body.success, true);
    assert.equal(body.location.latitude, 24.5);
    assert.equal(body.location.longitude, 91.5);
    assert.equal(tables.profile.rows.find((row) => row.id === ME).lastLocation.latitude, 24.5);
});

// ── live position (socket event location_update) ────────────────────────
test('live position: it is pushed only to connects who may see it', async () => {
    db();
    const myConnects = [FRIEND, FAR_FRIEND, QUIET, I_BLOCKED, BLOCKED_ME, ONE_SIDED, OFFICIAL, STRANGER];
    assert.deepEqual(named([...(await locationAudienceIds(ME, myConnects))]), named([FRIEND, FAR_FRIEND, QUIET]));
    // Quiet turned sharing off: nobody is sent Quiet's position.
    assert.deepEqual([...(await locationAudienceIds(QUIET, EVERYONE))], []);
    assert.deepEqual([...(await locationAudienceIds(I_BLOCKED, [ME]))], []);
    assert.deepEqual([...(await locationAudienceIds(BLOCKED_ME, [ME]))], []);
    assert.deepEqual([...(await locationAudienceIds(STRANGER, EVERYONE))], []);
    assert.deepEqual([...(await locationAudienceIds(OFFICIAL, EVERYONE))], []);
});

test.after(() => prisma.$disconnect().catch(() => {}));
