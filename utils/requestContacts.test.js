// People with a pending connect request are in the chat list, on both sides,
// from the moment the request is made. Run: node --test utils/requestContacts.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { prisma } = require('./db');
const { useDb } = require('../services/feed/testDb');
const conversationPage = require('./conversationPage');
const latest = { sent: [], received: [] };
conversationPage.latestMessageIdsByPeer = async (_id, direction) => latest[direction];
const officialAccount = require('./connectOfficialAccount');
officialAccount.ensureOfficialAccount = async () => ({ id: 'official' });
const { getChatList } = require('../controllers/messageController');
const relationships = require('../controllers/relationshipController');

const idOf = (n) => String(n).padStart(24, 'a');
const [ME, ANA, BEN, CLEO, DINA] = [1, 2, 3, 4, 5].map(idOf);
const at = (minutes) => new Date(Date.UTC(2026, 11, 21, 12, minutes));
const person = (id, fullName) => ({
    id, _id: id, fullName, username: fullName.toLowerCase(), profilePic: `${fullName}.jpg`, isActive: true,
    lastActive: at(0), user: `u${id}`, userDoc: { id: `u${id}`, firstName: fullName, surname: 'Test' },
    deviceTokens: ['secret'], email: 'secret',
});
const people = [[ME, 'Me'], [ANA, 'Ana'], [BEN, 'Ben'], [CLEO, 'Cleo'], [DINA, 'Dina']].map(([id, name]) => person(id, name));

// Only what was asked for, as the real database does.
const pick = (row, select) => Object.fromEntries(Object.entries(select)
    .filter(([key, wanted]) => wanted && key in row)
    .map(([key, wanted]) => [key, wanted.select ? pick(row[key], wanted.select) : row[key]]));

const db = (data) => {
    const tables = useDb({ profiles: people, ...data });
    // The list of connects comes joined to my own profile row.
    const findUnique = tables.profile.findUnique;
    tables.profile.findUnique = async (args) => {
        const row = await findUnique(args);
        if (row && args.select?.userDoc) return pick(row, args.select);
        if (!row || !args.select?.connects?.select?.connectDoc) return row;
        const connects = tables.profileConnect.rows.filter((edge) => edge.profile === row.id);
        return { ...row, _id: row.id, connects: connects.map((edge) => ({ connectDoc: people.find((p) => p.id === edge.connect) })) };
    };
    const findMany = tables.profile.findMany;
    tables.profile.findMany = async (args) => (await findMany(args)).map((row) => (args.select ? pick(row, args.select) : row));
    tables.message.findMany = async ({ where }) => (data.messages || []).filter((m) => where.id.in.includes(m.id));
    return tables;
};
const call = async (handler, me, { body = {}, query = {} } = {}) => {
    const sent = [];
    const io = { to: (room) => ({ emit: (event, data) => sent.push({ room, event, data }) }) };
    const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(data) { this.body = data; return this; },
    };
    const req = { body, query, headers: {}, profile: { _id: me, id: me, fullName: 'Me' }, app: { get: () => io } };
    await handler(req, res, (error) => { throw error; });
    return { code: res.code, body: res.body, sent };
};
const chatList = async (query = { requests: '1' }) => (await call(getChatList, ME, { query })).body;
const names = (list) => list.map((row) => `${row.person.fullName}${row.request ? `:${row.request.kind}` : ''}`);

test('sent and received requests are in the list, newest on top', async () => {
    latest.sent = ['m1'];
    db({
        connects: [{ profile: ME, connect: CLEO }],
        messages: [{ id: 'm1', senderId: ME, receiverId: CLEO, message: 'hi', timestamp: at(10) }],
        requests: [
            { profile: ME, requester: ANA, createdAt: at(20) },
            { profile: BEN, requester: ME, createdAt: at(5) },
            { profile: DINA, requester: ANA, createdAt: at(30) },
        ],
    });
    const list = await chatList();
    assert.deepEqual(names(list), ['Ana:received', 'Cleo', 'Ben:sent']);
    assert.deepEqual(list[0].messages, []);
    // Nothing private, and not whether they are online.
    assert.equal(list[0].isOnline, false);
    assert.equal(list[0].lastSeen, null);
    assert.equal(list[0].person.isActive, false);
    assert.equal(list[0].person.lastActive, undefined);
    assert.ok(!JSON.stringify(list[0]).includes('secret'));
    latest.sent = [];
});

test('older app versions get the list they know', async () => {
    db({ requests: [{ profile: ME, requester: ANA, createdAt: at(1) }] });
    assert.deepEqual(await chatList({}), { message: 'No Connects Found' });
    assert.deepEqual(names(await chatList()), ['Ana:received']);
    db({});
    assert.deepEqual(await chatList(), []);
});

test('someone connected or blocked is not listed as a request', async () => {
    db({
        connects: [{ profile: ME, connect: ANA }],
        requests: [
            { profile: ME, requester: ANA, createdAt: at(1) },
            { profile: ME, requester: BEN, createdAt: at(2) },
            { profile: CLEO, requester: ME, createdAt: at(3) },
        ],
        blocks: [{ profile: ME, blocked: BEN }, { profile: CLEO, blocked: ME }],
    });
    assert.deepEqual(names(await chatList()), ['Ana']);
});

test('a request tells both sides at once, each with the row of the other', async () => {
    const tables = db({});
    tables.connectRequest.create = async ({ data }) => {
        tables.connectRequest.rows.push({ ...data, createdAt: new Date() });
        return data;
    };
    Object.defineProperty(prisma, '$transaction', { value: async (work) => work({ profile: { findUnique: async () => null } }), configurable: true });
    const { body, sent } = await call(relationships.postConnectReq, ME, { body: { profile: ANA, relationTypes: ['Friend'] } });
    assert.equal(body.success, true, JSON.stringify(body));
    const told = Object.fromEntries(
        sent.filter((m) => m.event === 'connectRelationshipUpdate').map((m) => [m.room, m.data]),
    );
    assert.equal(told[ANA].contact.person.fullName, 'Me');
    assert.equal(told[ANA].contact.request.kind, 'received');
    assert.equal(told[ME].contact.person.fullName, 'Ana');
    assert.equal(told[ME].contact.request.kind, 'sent');
    assert.ok(!JSON.stringify(told).includes('secret'));
    assert.deepEqual(names(await chatList()), ['Ana:sent']);
});

// ── People I wrote to who are not connects ──────────────────────────────
test('someone I wrote to is in the list from the first message, connected or not', async () => {
    latest.sent = ['m1', 'm2'];
    latest.received = ['m3', 'm4'];
    db({
        connects: [{ profile: ME, connect: CLEO }],
        messages: [
            { id: 'm1', senderId: ME, receiverId: CLEO, message: 'hi Cleo', timestamp: at(10) },
            { id: 'm2', senderId: ME, receiverId: ANA, message: 'hello Ana', timestamp: at(20) },
            // Ana answered: the row shows the newest message of the two.
            { id: 'm3', senderId: ANA, receiverId: ME, message: 'who is this?', timestamp: at(25) },
            // Ben only wrote to me: a stranger is not among my contacts until I answer.
            { id: 'm4', senderId: BEN, receiverId: ME, message: 'buy now', timestamp: at(30) },
        ],
    });
    for (const query of [{ requests: '1' }, {}]) {
        const list = await chatList(query);
        assert.deepEqual(names(list), ['Ana', 'Cleo']);
        assert.equal(list[0].messages[0].message, 'who is this?');
        assert.equal(list[0].request, undefined);
        // Not connected: nothing private, and not whether they are online.
        assert.equal(list[0].isOnline, false);
        assert.equal(list[0].lastSeen, null);
        assert.equal(list[0].person.lastActive, undefined);
        assert.ok(!JSON.stringify(list[0]).includes('secret'));
    }
    latest.sent = [];
    latest.received = [];
});

test('someone I wrote to is listed once, and not when blocked', async () => {
    latest.sent = ['m1', 'm2', 'm3', 'm4'];
    db({
        messages: [
            { id: 'm1', senderId: ME, receiverId: ANA, message: 'one', timestamp: at(1) },
            { id: 'm2', senderId: ME, receiverId: BEN, message: 'two', timestamp: at(2) },
            { id: 'm3', senderId: ME, receiverId: CLEO, message: 'three', timestamp: at(3) },
            { id: 'm4', senderId: ME, receiverId: ME, message: 'note to self', timestamp: at(4) },
        ],
        // Ana also has a request from me: she stays that one row.
        requests: [{ profile: ANA, requester: ME, createdAt: at(0) }],
        blocks: [{ profile: BEN, blocked: ME }],
    });
    assert.deepEqual(names(await chatList()), ['Cleo', 'Ana:sent']);
    // An app that never asks for requests, with no connects at all, still gets the people it wrote to.
    assert.deepEqual(names(await chatList({})), ['Cleo', 'Ana']);
    latest.sent = [];
});
