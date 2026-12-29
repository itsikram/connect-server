// Posts, watches and stories are public: whoever reads one, also signed out,
// receives its author. Private columns must never be part of that author.
const { test } = require('node:test');
const assert = require('node:assert');
const { Prisma } = require('@prisma/client');
const { profileArgs } = require('./contentShape');

const PUBLIC_PROFILE = ['id', 'fullName', 'displayName', 'username', 'nickname', 'banglaName', 'profilePic', 'coverPic', 'bio', 'isOfficial', 'isVerified', 'isActive', 'lastActive', 'user', 'userDoc'];
const PUBLIC_USER = ['id', 'firstName', 'surname'];

test('an author without a field list holds display fields only', () => {
    const args = profileArgs();
    assert.ok(args.select, 'must be a select list: an include sends every column');
    assert.deepEqual(Object.keys(args.select).filter((field) => !PUBLIC_PROFILE.includes(field)), []);
    assert.deepEqual(Object.keys(args.select.userDoc.select).filter((field) => !PUBLIC_USER.includes(field)), []);
    const columns = Object.values(Prisma.ProfileScalarFieldEnum);
    for (const field of Object.keys(args.select)) assert.ok(field === 'userDoc' || columns.includes(field), field);
});

test('a field list without user fields never falls back to the whole user row', () => {
    const { userDoc } = profileArgs(['profilePic']).select;
    assert.deepEqual(Object.keys(userDoc.select).sort(), [...PUBLIC_USER].sort());
});
