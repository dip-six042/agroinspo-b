// What must hold when the data lives in MongoDB: restarts, outages, overlapping servers, files and the first copy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { openMongo } from '../../src/mongo.js';
import { openDatabase } from '../../src/db.js';
import { diskFiles } from '../../src/files.js';
import { createApp } from '../../src/app.js';
import { hashPassword, now } from '../../src/security.js';
import { testMongo } from './server.js';

let mongo, client;
const names = [];
const fresh = () => (names.push(`s_${randomUUID().slice(0, 12)}`), names.at(-1));
const addUser = (db, id = randomUUID()) =>
  (db.run('INSERT INTO users (id,email,password_hash,name,role,email_verified,onboarded,created_at,updated_at) VALUES (?,?,?,?,?,1,1,?,?)',
    id, `${id}@test.ng`, hashPassword('a-good-password'), 'Ada', 'farmer', now(), now()), id);
async function serve(db, extra = {}) {
  const server = createServer(createApp({ db, mailer: { send: async () => {} }, config: { ipRateLimits: false }, ...extra }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, path, body, type = 'application/json') => {
    const res = await fetch(base + path, { method, headers: { Cookie: cookie, ...(body ? { 'Content-Type': type } : {}) }, body: body && (type === 'application/json' ? JSON.stringify(body) : body) });
    for (const c of res.headers.getSetCookie()) cookie = c.split(';')[0];
    return res;
  };
  return { call, close: () => new Promise((r) => server.close(r)) };
}

before(async () => {
  mongo = await testMongo();
  client = await new MongoClient(mongo.uri).connect();
});
after(async () => {
  for (const n of names) await client.db(n).dropDatabase();
  await client.close();
  await mongo.stop();
});

test('sign-up, post and photo are in MongoDB before the reply, and survive a restart', async () => {
  const dbName = fresh();
  let db = await openMongo({ uri: mongo.uri, dbName });
  let app = await serve(db);
  const up = await app.call('POST', '/api/auth/signup', { name: 'Bello Musa', email: 'bello@test.ng', password: 'a-good-password', role: 'farmer', acceptTerms: true });
  assert.equal(up.status, 201);
  assert.equal(await client.db(dbName).collection('users').countDocuments({ email: 'bello@test.ng' }), 1);
  db.run('UPDATE users SET email_verified = 1');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300_000, 7)]);
  const ph = await (await app.call('POST', '/api/posts/photos', png, 'image/png')).json();
  const post = await app.call('POST', '/api/posts', { topic: 'crops', body: 'My maize is ready', kind: 'discussion', photoId: ph.photoId });
  assert.ok(post.status < 300, await post.text());
  assert.equal(await client.db(dbName).collection('uploads.files').countDocuments({ _id: ph.photoId }), 1);
  await app.close();
  await db.close();

  db = await openMongo({ uri: mongo.uri, dbName });
  app = await serve(db);
  assert.equal((await app.call('POST', '/api/auth/login', { email: 'bello@test.ng', password: 'a-good-password' })).status, 200);
  const feed = await (await app.call('GET', '/api/posts')).json();
  assert.equal(feed.posts[0].body, 'My maize is ready');
  const img = await app.call('GET', feed.posts[0].imageUrl);
  assert.equal(img.status, 200);
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), png);
  assert.equal(await db.files.get('no-such-file'), null);
  await app.close();
  await db.close();
});

test('undone transactions leave nothing behind; deletes and linked deletes reach MongoDB', async () => {
  const dbName = fresh();
  const db = await openMongo({ uri: mongo.uri, dbName });
  const users = client.db(dbName).collection('users');
  assert.throws(() => db.tx(() => { addUser(db); throw new Error('stop'); }), /stop/);
  await db.flush();
  assert.equal(await users.countDocuments(), 0);
  const id = addUser(db);
  db.run('INSERT INTO sessions (id,user_id,expires_at,created_at) VALUES (?,?,?,?)', 's1', id, now(), now());
  db.run('INSERT INTO follows (user_id,target_type,target,created_at) VALUES (?,?,?,?)', id, 'topic', 'crops', now());
  await db.flush();
  assert.equal(await client.db(dbName).collection('sessions').countDocuments(), 1);
  assert.equal(await client.db(dbName).collection('follows').countDocuments(), 1);
  db.run('DELETE FROM users WHERE id = ?', id);
  await db.flush();
  for (const t of ['users', 'sessions', 'follows']) assert.equal(await client.db(dbName).collection(t).countDocuments(), 0, t);
  await db.close();
});

test('a second server takes over; the first can no longer save or move money', async () => {
  const dbName = fresh();
  const first = await openMongo({ uri: mongo.uri, dbName });
  let paid = 0;
  const app = await serve(first, { payments: { name: 'x', payout: async () => paid++, initialize: async () => {}, refund: async () => {} } });
  const kept = addUser(first);
  await first.flush();
  const second = await openMongo({ uri: mongo.uri, dbName });
  assert.ok(second.get('SELECT 1 FROM users WHERE id = ?', kept));
  await assert.rejects(first.confirmOwner());
  addUser(first);
  await assert.rejects(first.flush());
  const r = await app.call('GET', '/api/health');
  assert.equal(r.status, 503); // tells the host to restart it
  assert.equal(paid, 0);
  addUser(second);
  await second.flush();
  assert.equal(await client.db(dbName).collection('users').countDocuments(), 2);
  await app.close();
  await first.close();
  await second.close();
});

test('money is never requested by a server that lost the database', async () => {
  const dbName = fresh();
  const db = await openMongo({ uri: mongo.uri, dbName });
  let calls = 0;
  const handler = createApp({ db, mailer: { send: async () => {} }, payments: { name: 'x', payout: async () => ++calls, refund: async () => ++calls, initialize: async () => ++calls } });
  await handler.kit.payments.payout({});
  assert.equal(calls, 1);
  await client.db(dbName).collection('_agro').updateOne({ _id: 'owner' }, { $set: { token: 'someone-else' } });
  await assert.rejects(handler.kit.payments.payout({}));
  await assert.rejects(handler.kit.payments.refund({}));
  assert.equal(calls, 1);
  await db.close();
});

test('if MongoDB rejects a save the person is told, and the change is saved on the next try', async () => {
  const dbName = fresh();
  const db = await openMongo({ uri: mongo.uri, dbName });
  const app = await serve(db);
  const admin = client.db('admin');
  const blocked = await admin.command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['update', 'bulkWrite'], errorCode: 13 } }).then(() => true, () => false);
  if (blocked) {
    const r = await app.call('POST', '/api/auth/signup', { name: 'Chi Obi', email: 'chi@test.ng', password: 'a-good-password', role: 'farmer', acceptTerms: true });
    assert.equal(r.status, 503);
    assert.equal(r.headers.getSetCookie().length, 0);
    assert.equal((await r.json()).error.code, 'not_saved');
    assert.equal((await app.call('GET', '/api/posts')).status, 200); // reading goes on
    await admin.command({ configureFailPoint: 'failCommand', mode: 'off' });
  } else {
    console.log('fail points are off on this MongoDB; the outage half of this test was skipped');
    addUser(db);
  }
  await db.flush();
  assert.equal(await client.db(dbName).collection('users').countDocuments(), 1);
  await app.close();
  await db.close();
});

test('the first start copies the SQLite data and uploads exactly, once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agro-mongo-'));
  const file = join(dir, 'old.db');
  const old = openDatabase(file);
  const ids = Array.from({ length: 1200 }, () => addUserFast(old));
  diskFiles(dir).put('f1', Buffer.from('%PDF-1.4 hello'));
  old.run('INSERT INTO files (id, owner_id, kind, filename, mime, size_bytes, sha256, storage_key, created_at) VALUES (?,?,?,?,?,?,?,?,?)', 'f1', ids[0], 'cv', 'cv.pdf', 'application/pdf', 14, 'x', 'f1', now());
  old.close();
  const dbName = fresh();
  let db = await openMongo({ uri: mongo.uri, dbName, importFile: file, uploadDir: dir });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1200);
  assert.equal(await client.db(dbName).collection('users').countDocuments(), 1200);
  assert.equal((await db.files.get('f1')).toString(), '%PDF-1.4 hello');
  db.run('DELETE FROM users WHERE id = ?', ids[5]);
  await db.close();
  db = await openMongo({ uri: mongo.uri, dbName, importFile: file, uploadDir: dir });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1199, 'the old file is not copied again');
  const check = openDatabase(file);
  assert.equal(check.get('SELECT COUNT(*) AS n FROM users').n, 1200, 'the old file is left as it was');
  check.close();
  await db.close();
});
const hash = hashPassword('a-good-password');
function addUserFast(db) {
  const id = randomUUID();
  db.run('INSERT INTO users (id,email,password_hash,name,role,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', id, `${id}@t.ng`, hash, 'A', 'farmer', now(), now());
  return id;
}

test('data saved by an older version is upgraded; data from a newer version is refused', async () => {
  const dbName = fresh();
  let db = await openMongo({ uri: mongo.uri, dbName });
  const id = addUser(db);
  await db.close();
  const s = client.db(dbName);
  // As it was before 008 (post photos), 009 (the institute) and 010 (experts).
  await s.collection('schema_migrations').deleteMany({ _id: { $gte: 8 } });
  for (const t of ['expert_applications', 'class_ideas', 'post_photos', 'site_images', 'people', 'articles', 'comment_likes', 'contact_messages']) await s.collection(t).drop().catch(() => {});
  await s.collection('users').updateMany({}, { $unset: { phone: '' } });
  db = await openMongo({ uri: mongo.uri, dbName });
  assert.ok(db.get('SELECT 1 FROM users WHERE id = ?', id));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM post_photos').n, 0);
  assert.equal(await s.collection('schema_migrations').countDocuments({ _id: { $in: [8, 9, 10] } }), 3);
  assert.equal((await s.collection('users').findOne({ email: `${id}@test.ng` })).phone, '');
  await db.close();
  await s.collection('schema_migrations').insertOne({ _id: 999, version: 999, applied_at: now() });
  await assert.rejects(openMongo({ uri: mongo.uri, dbName }), /newer version/);
});

test('a wrong link fails clearly and never shows the password', async () => {
  for (const uri of ['mongodb://user:SECRETPW@', 'not-a-link SECRETPW'])
    await assert.rejects(openMongo({ uri, dbName: 'x' }), (e) => /MONGODB_URI|reached/.test(e.message) && !e.message.includes('SECRETPW'));
});
