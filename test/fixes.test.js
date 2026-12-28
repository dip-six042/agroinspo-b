// Regression tests for bugs found in the December 2026 review.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { createMailer } from '../src/mailer.js';
import { createApp } from '../src/app.js';
import { hashPassword, newId, now } from '../src/security.js';

let server, base, db, admin, spec, farmer, other;
const inHours = (h) => new Date(Date.now() + h * 3600000).toISOString();
function client() {
  let cookie = '';
  return async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body && JSON.stringify(body)
    });
    for (const c of res.headers.getSetCookie()) cookie = c.split(';')[0];
    return { status: res.status, ...(res.headers.get('content-type').includes('json') ? await res.json() : { text: await res.text() }) };
  };
}
async function member(role, name) {
  const id = newId();
  const email = `${id.slice(0, 8)}@test.ng`;
  db.run('INSERT INTO users (id,email,password_hash,name,role,email_verified,onboarded,created_at,updated_at) VALUES (?,?,?,?,?,1,1,?,?)',
    id, email, hashPassword('a-good-password'), name, role, now(), now());
  const c = client();
  await c('POST', '/api/auth/login', { email, password: 'a-good-password' });
  return { c, id };
}
const pay = (url, headers = {}) => client()('POST', new URL(url).pathname + '/complete', { outcome: 'success' }, headers);

before(async () => {
  db = openDatabase(':memory:');
  const slowMailer = { send: () => new Promise(() => {}) }; // a provider that never answers
  server = createServer(createApp({
    db, mailer: slowMailer,
    config: { appUrl: ' https://app.test/ ', allowedOrigins: ['https://app.test'], ipRateLimits: false, uploadDir: mkdtempSync(join(tmpdir(), 'agro-fix-')) }
  }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  [admin, spec, farmer, other] = [await member('admin', 'Admin'), await member('specialist', 'Dr Ada'), await member('farmer', 'Bello'), await member('enthusiast', 'Ojo')];
});
after(() => server.close());

test('malformed addresses get an answer and never crash the server', async () => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/index.js', import.meta.url))],
    { env: { ...process.env, PORT: '18799', DATABASE_FILE: join(mkdtempSync(join(tmpdir(), 'agro-crash-')), 'a.db'), ADMIN_EMAIL: '' } });
  try {
    await new Promise((r) => child.stdout.on('data', r));
    for (const path of ['/%zz', '//', '/api/posts/%zz', '/api/health']) {
      const status = await new Promise((resolve, reject) => request({ port: 18799, path, agent: false }, (r) => (r.resume(), resolve(r.statusCode))).on('error', reject).end());
      assert.ok(status < 500, `${path} -> ${status}`);
    }
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
  }
});

test('sign-up answers at once even when the email provider hangs', async () => {
  const r = await Promise.race([
    client()('POST', '/api/auth/signup', { name: 'New Person', email: 'new@test.ng', password: 'a-good-password', role: 'farmer', acceptTerms: true }),
    new Promise((r) => setTimeout(() => r({ status: 'timeout' }), 3000))
  ]);
  assert.equal(r.status, 201);
});

test('test checkout works from the API’s own address', async () => {
  const e = await spec.c('POST', '/api/events', { title: 'Soil health basics', description: 'A practical session on soil testing.', topic: 'crops', startsAt: inHours(48), durationMin: 60, priceNgn: 5000 });
  const r = await farmer.c('POST', `/api/events/${e.event.id}/register`, {});
  assert.equal((await pay(r.checkoutUrl, { Origin: 'https://api.other.test' })).status, 200);
  assert.equal((await farmer.c('GET', `/api/events/${e.event.id}`)).event.myRegistration, 'registered');

  // Moderators removing that event refund the ticket.
  const report = await other.c('POST', '/api/reports', { targetType: 'event', targetId: e.event.id, reason: 'scam' });
  assert.equal((await admin.c('POST', `/api/admin/reports/${report.report.id}/resolve`, { action: 'remove_content', note: 'Not a real event' })).refundFailures, 0);
  assert.equal(db.get('SELECT status FROM payments WHERE reference = ?', r.reference).status, 'refunded');
});

test('an event whose time has passed leaves the upcoming list; a live one left open is ended', async () => {
  const mk = async () => (await spec.c('POST', '/api/events', { title: 'Irrigation evening', description: 'Drip irrigation for small farms.', topic: 'crops', startsAt: inHours(5), durationMin: 60 })).event.id;
  const [missed, open] = [await mk(), await mk()];
  db.run('UPDATE events SET starts_at = ? WHERE id = ?', inHours(-4), missed);
  db.run("UPDATE events SET starts_at = ?, status = 'live' WHERE id = ?", inHours(-4), open);
  await server.listeners('request')[0].tick();
  const ids = (await other.c('GET', '/api/events')).events.map((e) => e.id);
  assert.ok(!ids.includes(missed) && !ids.includes(open));
  assert.equal(db.get('SELECT status FROM events WHERE id = ?', open).status, 'ended');
  assert.equal((await other.c('POST', `/api/events/${missed}/register`, {})).status, 400);
});

test('slots: a removed time can be offered again, and a lapsed checkout can’t double-book', async () => {
  await spec.c('PUT', '/api/me/specialist', { headline: 'Soil and maize agronomy', credentials: ['PhD'] });
  const s = (await spec.c('POST', '/api/me/services', { title: 'Soil review', description: 'We go through your soil report together.', topic: 'crops', durationMin: 60, priceNgn: 20000 })).service;
  const at = inHours(72);
  await spec.c('POST', '/api/me/slots', { startsAt: [at], durationMin: 60 });
  const slot = db.get('SELECT id FROM availability_slots WHERE starts_at = ?', at).id;
  await spec.c('DELETE', `/api/me/slots/${slot}`);
  assert.equal((await spec.c('POST', '/api/me/slots', { startsAt: [at], durationMin: 60 })).added, 1);
  const book = (m) => m.c('POST', '/api/bookings', { serviceId: s.id, slotId: slot, objective: 'My maize is yellowing on the older leaves.' });
  const first = await book(farmer);
  db.run('UPDATE availability_slots SET held_until = ? WHERE id = ?', inHours(-1), slot);
  const second = await book(other);
  await pay(first.checkoutUrl);
  await pay(second.checkoutUrl);
  await server.listeners('request')[0].tick();
  assert.equal((await farmer.c('GET', `/api/bookings/${first.bookingId}`)).booking.status, 'cancelled');
  assert.equal((await other.c('GET', `/api/bookings/${second.bookingId}`)).booking.status, 'confirmed');
  assert.equal(db.get('SELECT status FROM payments WHERE reference = ?', first.reference).status, 'refunded');
});

test('jobs: an expired listing renews with a new closing date, and paying never skips review', async () => {
  const day = (n) => inHours(24 * n).slice(0, 10);
  const job = { title: 'Farm supervisor', description: 'Supervise planting and harvest on a maize farm.', category: 'farm-management', employmentType: 'full-time', location: 'Kaduna', closingDate: day(20) };
  const id = (await farmer.c('POST', '/api/jobs', job)).job.id;
  db.run("UPDATE jobs SET status = 'expired', closing_date = ? WHERE id = ?", day(-2), id);
  assert.equal((await farmer.c('POST', `/api/jobs/${id}/renew`, { plan: 'standard' })).status, 400);
  await pay((await farmer.c('POST', `/api/jobs/${id}/renew`, { plan: 'standard', closingDate: day(25) })).checkoutUrl);
  assert.deepEqual({ ...db.get('SELECT status, closing_date FROM jobs WHERE id = ?', id) }, { status: 'published', closing_date: day(25) });
  const again = await farmer.c('POST', `/api/jobs/${id}/renew`, { plan: 'standard' });
  await farmer.c('PATCH', `/api/jobs/${id}`, { ...job, title: 'Something different' });
  await pay(again.checkoutUrl);
  assert.equal(db.get('SELECT status FROM jobs WHERE id = ?', id).status, 'under_review');
});

test('a payout account swapped after the batch was prepared is not paid', async () => {
  const seller = await member('specialist', 'Seller');
  const old = inHours(-48);
  db.run("INSERT INTO ledger_entries (id, account_id, entry_type, amount_ngn, source_type, source_id, available_at, created_at) VALUES (?,?,'sale',50000,'adjustment','x',?,?)", newId(), seller.id, old, old);
  await seller.c('PUT', '/api/me/payout-account', { bankCode: '058', accountNumber: '0123456789' });
  db.run('UPDATE payout_accounts SET verified_at = ?, updated_at = ? WHERE user_id = ?', old, old, seller.id);
  const { batch } = await admin.c('POST', '/api/admin/payout-batches', {});
  await new Promise((r) => setTimeout(r, 5));
  await seller.c('PUT', '/api/me/payout-account', { bankCode: '044', accountNumber: '9999999999' });
  const other = await member('admin', 'Second Admin');
  const r = await other.c('POST', `/api/admin/payout-batches/${batch.id}/approve`, {});
  assert.equal(r.batch.payouts.find((p) => p.user.id === seller.id).status, 'failed');
});

test('investment export neutralises spreadsheet formulas from the public form', async () => {
  await client()('POST', '/api/investment/waitlist', { consent: true, fullName: '=HYPERLINK("x")', email: 'i@test.ng', phone: '08012345678', sector: 'crops', country: 'Nigeria', location: 'Lagos' });
  assert.match((await admin.c('GET', '/api/admin/investment/export')).text, /"'=HYPERLINK/);
});

test('a post can carry a photo, which is public only while the post is', async () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: db.get('SELECT email FROM users WHERE id = ?', farmer.id).email, password: 'a-good-password' }) });
  const Cookie = login.headers.getSetCookie()[0].split(';')[0];
  const send = (body, type = 'image/jpeg', headers = { Cookie }) => fetch(base + '/api/posts/photos', { method: 'POST', headers: { 'Content-Type': type, ...headers }, body });
  assert.equal((await send(jpg, 'image/jpeg', {})).status, 401);
  assert.equal((await send(Buffer.from('<svg onload=alert(1)>'))).status, 400);
  assert.equal((await send(jpg, 'image/svg+xml')).status, 415);
  const { photoId, imageUrl } = await (await send(jpg)).json();
  assert.equal((await fetch(base + imageUrl)).status, 404, 'hidden before posting');
  assert.equal((await other.c('POST', '/api/posts', { topic: 'crops', body: 'Not my photo', photoId })).status, 400);
  const made = await farmer.c('POST', '/api/posts', { topic: 'crops', body: 'Leaf spots on my maize', photoId });
  assert.equal(made.post.imageUrl, imageUrl);
  assert.equal((await farmer.c('POST', '/api/posts', { topic: 'crops', body: 'Same photo twice', photoId })).status, 400);
  const seen = await fetch(base + imageUrl);
  assert.equal(seen.status, 200);
  assert.equal(seen.headers.get('content-type'), 'image/jpeg');
  await farmer.c('DELETE', `/api/posts/${made.post.id}`);
  assert.equal((await fetch(base + imageUrl)).status, 404, 'hidden after the post is deleted');
});
