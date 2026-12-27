// A row holds whatever file address its author sent. These tests make sure that
// removing a row never takes along a file that is somebody else's or in use.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { Prisma } = require('@prisma/client');

const stub = (file, exports) => {
  const resolved = require.resolve(file);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const tables = {};
const deleted = [];
const uploadedBy = {};
const busy = {}; // file -> how many more questions fail
let failure = null;
// Knows just the SQL that mediaOwnership.js writes: LIKE, owner list, skipped types.
const $queryRaw = async ({ sql, values }) => {
  if (failure) throw failure;
  const table = /FROM `(\w+)`/.exec(sql)[1];
  const wanted = values.filter((value) => /^%.*%$/.test(value)).map((value) => value.slice(1, -1).replace(/\\(.)/g, '$1'));
  const rest = values.filter((value) => !/^%.*%$/.test(value)).slice(0, -1);
  const owner = /`(\w+)` AS owner/.exec(sql)?.[1];
  const at = /`(\w+)` AS at/.exec(sql)?.[1];
  const columns = [...sql.matchAll(/`(\w+)` AS `c\d+`/g)].map((match) => match[1]);
  return (tables[table] || [])
    .filter((row) => columns.some((column) => wanted.some((key) => JSON.stringify(row[column] ?? '').includes(key))))
    .filter((row) => !/ AND `\w+` IN \(/.test(sql) || rest.includes(row[owner]))
    .filter((row) => !/`type` NOT IN/.test(sql) || !['share', 'shareWatch'].includes(row.type))
    .map((row) => ({ owner: owner ? row[owner] : null, at: at ? row[at] : null, ...Object.fromEntries(columns.map((column, index) => [`c${index}`, row[column] ?? null])) }));
};
stub('./db', { Prisma, prisma: { $queryRaw } });
stub('./googleDrive', {
  parseDriveMediaUrl: (value) => {
    const match = typeof value === 'string' && value.match(/\/api\/media\/(\w+)\/(\w+)/);
    return match ? { account: match[1], fileId: match[2] } : null;
  },
  getDriveFileOwner: async (_, fileId) => {
    if (busy[fileId] > 0) { busy[fileId] -= 1; throw new Error('Google is busy'); }
    return uploadedBy[fileId] || null;
  },
  deleteFromDrive: async (_, fileId) => { deleted.push(fileId); return { result: 'ok' }; },
});
stub('./cloudinary', { getAccountForCloudName: (name) => name, withCloudinaryAccount: async () => { throw new Error('not used here'); } });
const { deleteCloudinaryResources } = require('./cloudinaryCleanup');
const { PLACES } = require('./mediaOwnership');

const url = (id) => `https://api.test/api/media/main/${id}/photo.jpg`;
const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const remove = async (...args) => { deleted.length = 0; await deleteCloudinaryResources(...args); return [...deleted]; };
beforeEach(() => {
  for (const name of Object.keys(tables)) delete tables[name];
  for (const id of Object.keys(uploadedBy)) delete uploadedBy[id];
  failure = null;
});

for (const recorded of [true, false]) {
  const label = recorded ? 'recorded owner' : 'older file';
  const file = () => { if (recorded) uploadedBy.photo1 = 'victim'; };

  test(`${label}: a row that names somebody else's photo cannot delete it`, async () => {
    file();
    tables.posts = [{ author: 'victim', type: 'post', photos: url('photo1') }];
    assert.deepEqual(await remove([url('photo1')], { owner: 'attacker', since: at(9) }), []);
    assert.deepEqual(await remove([url('photo1')]), []);
  });

  test(`${label}: the owner's own row takes the photo along, also when others shared or forwarded it`, async () => {
    file();
    tables.posts = [{ author: 'friend', type: 'share', photos: url('photo1') }];
    tables.messages = [{ senderId: 'friend', attachment: url('photo1'), timestamp: at(5) }];
    assert.deepEqual(await remove([url('photo1')], { owner: 'victim', since: at(1) }), ['photo1']);
  });

  test(`${label}: a photo that is still used by its owner stays`, async () => {
    file();
    tables.profiles = [{ id: 'victim', profilePic: url('photo1') }];
    assert.deepEqual(await remove([url('photo1')], { owner: 'victim', since: at(1) }), []);
  });

  test(`${label}: deleting a forward leaves the original message's photo`, async () => {
    file();
    tables.messages = [{ senderId: 'victim', attachment: url('photo1'), timestamp: at(1) }];
    assert.deepEqual(await remove([{ url: url('photo1'), owner: 'attacker', since: at(5) }]), []);
  });
}

test("the site's own files never go through a user's row", async () => {
  uploadedBy.app1 = 'admin';
  tables.connects = [{ apkUrl: url('app2') }];
  assert.deepEqual(await remove([url('app1'), url('app2')], { owner: 'attacker', since: at(1) }), []);
  assert.deepEqual(await remove([url('app1')], { anyOwner: true }), ['app1']);
});

test('a file Google says nothing about stays, the others go', async (t) => {
  t.mock.method(console, 'error', () => {});
  Object.assign(busy, { once: 1, always: 9 });
  assert.deepEqual((await remove([url('photo1'), url('once'), url('always')], { owner: 'victim' })).sort(), ['once', 'photo1']);
});

test('a table that was never created uses nothing; any other database error keeps the files', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    failure = Object.assign(new Error("Raw query failed. Code: `1146`. Message: `Table 'x.meals' doesn't exist`"), { code: 'P2010' });
    assert.deepEqual(await remove([url('photo1')], { owner: 'victim' }), ['photo1']);
    failure = new Error('connection lost');
    assert.deepEqual(await remove([url('photo1')], { owner: 'victim' }), []);
  } finally {
    console.error = quiet;
  }
});

// Whole words of a column name: "profile" is no "file" and "topic" no "pic".
const MEDIA_WORD = /^(pics?|photos?|images?|gallery|thumb(nail)?|videos?|music|audio|attachments?|background|urls?|files?|logo|icon|media)$/;
const ABOUT_WORD = /^(id|name|status|error|prompt|model|provider|style|enc)$/; // says something about a file, holds none
// Reviewed: these only point at somebody else's file, or at no stored file at all.
const NO_FILE = ['Notification.icon', 'SavedVideo.sourceUrl', 'YtDownloadProgress.file_url', 'Connect.siteUrl', 'ServerSettings.singleServerUrl', 'DriveSettings.publicBaseUrl', 'AiSettings.cursorRepoUrl'];

test('every column that can hold a file address is known', () => {
  const models = Prisma.dmmf.datamodel.models;
  for (const place of PLACES) {
    const fields = models.find((model) => model.name === place.model).fields.map((field) => field.name);
    for (const name of [...place.columns, place.owner, place.at, place.skip?.column].filter(Boolean)) assert.ok(fields.includes(name), `${place.model}.${name}`);
  }
  const known = new Set([...PLACES.flatMap((place) => place.columns.map((name) => `${place.model}.${name}`)), ...NO_FILE]);
  const holdsFile = (name) => {
    const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[ _]/);
    return words.some((word) => MEDIA_WORD.test(word)) && !words.some((word) => ABOUT_WORD.test(word));
  };
  const missing = models.flatMap((model) => model.fields
    .filter((field) => field.kind !== 'object' && ['String', 'Json'].includes(field.type) && holdsFile(field.name))
    .map((field) => `${model.name}.${field.name}`)
    .filter((name) => !known.has(name)));
  assert.deepEqual(missing, [], 'add new file columns to PLACES in utils/mediaOwnership.js');
});
