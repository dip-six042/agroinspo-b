// The institute site: webinars and their private joining link, articles, forum, e-books, people, contact.  Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDatabase } from '../src/db.js';
import { createMailer } from '../src/mailer.js';
import { createApp } from '../src/app.js';
import { hashPassword, newId, now } from '../src/security.js';
import { ARTICLE_TOPICS } from '../src/routes/institute.js';
import { addStarterArticles, starterArticles } from '../src/starter.js';

const MEET = 'https://meet.google.com/abc-defg-hij';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\ntest');
let server, base, db, app, admin;

before(async () => {
  db = openDatabase(':memory:');
  app = createApp({ db, mailer: createMailer(db, { log: false }), config: { appUrl: 'http://app.test', allowedOrigins: ['http://app.test'], exposeDevLinks: true, ipRateLimits: false } });
  server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  db.run("INSERT INTO users (id,email,password_hash,name,role,email_verified,onboarded,created_at,updated_at) VALUES (?, 'boss@test.ng', ?, 'Boss', 'admin', 1, 1, ?, ?)", newId(), hashPassword('admin-password-1'), now(), now());
  admin = client();
  await admin('POST', '/api/auth/login', { email: 'boss@test.ng', password: 'admin-password-1' });
});
after(() => server.close());

function client() {
  let cookie = '';
  return async (method, path, body, type) => {
    const res = await fetch(base + path, {
      method, headers: { ...(body ? { 'Content-Type': type || 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? (type ? body : JSON.stringify(body)) : undefined
    });
    for (const c of res.headers.getSetCookie()) cookie = c.split(';')[0];
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch { json = { text }; }
    return { status: res.status, headers: res.headers, raw: text, ...json, http: res.status };
  };
}
let n = 0;
async function member(name = 'Amina Bello', verified = true) {
  const c = client();
  const email = `m${++n}@test.ng`;
  const r = await c('POST', '/api/auth/signup', { name, email, password: 'correct-horse-9', role: 'farmer', acceptTerms: true });
  assert.equal(r.http, 201, r.raw);
  if (verified) await c('POST', '/api/auth/verify-email', { token: new URL(r.devVerifyLink).searchParams.get('verify') });
  return Object.assign(c, { id: r.user.id, email });
}
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const webinar = async (extra = {}) => {
  const r = await admin('POST', '/api/admin/webinars', {
    title: 'Start your first 100 layers', description: 'What to buy and what it costs.', outline: 'Costs\n\nSpace and cages', startsAt: inHours(48), durationMin: 90,
    priceNgn: 5000, capacity: 50, joinUrl: MEET, recording: true, published: true, ...extra
  });
  assert.equal(r.http, 201, r.raw);
  return r.webinar;
};
const pay = async (reference, outcome = 'success') => client()('POST', `/api/payments/dummy-checkout/${reference}/complete`, { outcome });
const startsIn = (id, minutes) => db.run('UPDATE events SET starts_at = ? WHERE id = ?', new Date(Date.now() + minutes * 60_000).toISOString(), id);
const mails = (to, subject) => db.all('SELECT * FROM email_outbox WHERE to_email = ? AND subject LIKE ?', to, `%${subject}%`);

test('the joining link reaches ticket holders only, from 30 minutes before the start', async () => {
  const w = await webinar();
  assert.equal(w.joinUrl, MEET); // the admin sees it
  assert.deepEqual(w.outline, ['Costs', 'Space and cages']);
  const [buyer, other, visitor] = [await member(), await member('Musa'), client()];

  let r = await buyer('POST', `/api/webinars/${w.id}/ticket`, { phone: '0803 123 4567' });
  assert.equal(r.status, 'pending_payment');
  assert.equal((await buyer('GET', '/api/auth/me')).user.phone, '0803 123 4567');
  assert.equal((await buyer('POST', `/api/webinars/${w.id}/ticket`)).reference, r.reference, 'a started payment is reused');
  startsIn(w.id, 10);
  assert.equal((await buyer('POST', `/api/webinars/${w.id}/join`)).http, 403, 'not before paying');
  startsIn(w.id, 60);
  await pay(r.reference);
  assert.equal((await buyer('POST', `/api/webinars/${w.id}/join`)).error.code, 'too_early');
  assert.equal(mails(buyer.email, 'Your ticket').length, 1);
  assert.ok(!mails(buyer.email, 'Your ticket')[0].body.includes(MEET));

  startsIn(w.id, 20);
  assert.equal((await buyer('POST', `/api/webinars/${w.id}/join`)).joinUrl, MEET);
  assert.equal((await other('POST', `/api/webinars/${w.id}/join`)).http, 403);
  assert.equal((await visitor('POST', `/api/webinars/${w.id}/join`)).http, 401);
  for (const [who, path] of [[visitor, '/api/webinars'], [visitor, `/api/webinars/${w.id}`], [visitor, '/api/home'], [visitor, `/api/events/${w.id}`], [visitor, '/api/events'], [other, `/api/webinars/${w.id}`], [buyer, `/api/webinars/${w.id}`], [buyer, '/api/me/webinars'], [buyer, `/api/events/${w.id}`]]) {
    const res = await who('GET', path);
    assert.equal(res.http, 200, path);
    assert.ok(!res.raw.includes('meet.google.com') && !res.raw.includes('joinUrl'), `${path} must not contain the link`);
  }
  assert.equal((await buyer('GET', `/api/webinars/${w.id}`)).webinar.myTicket, true);
  startsIn(w.id, -300);
  assert.equal((await buyer('POST', `/api/webinars/${w.id}/join`)).http, 400, 'closed afterwards');
});

test('drafts are hidden, seats run out, free seats need no payment', async () => {
  const draft = await webinar({ published: false, title: 'Secret draft class' });
  const [a, b, c] = [await member(), await member(), await member()];
  assert.equal((await a('GET', `/api/webinars/${draft.id}`)).http, 404);
  assert.equal((await a('GET', `/api/events/${draft.id}`)).http, 404);
  assert.equal((await a('POST', `/api/webinars/${draft.id}/ticket`)).http, 404);
  assert.ok(!(await a('GET', '/api/webinars')).raw.includes('Secret draft'));
  assert.equal((await admin('DELETE', `/api/admin/webinars/${draft.id}`)).http, 200);

  const w = await webinar({ capacity: 1 });
  const first = await a('POST', `/api/webinars/${w.id}/ticket`);
  assert.equal((await b('POST', `/api/webinars/${w.id}/ticket`)).error.code, 'full', 'the seat is held while the first person pays');
  await pay(first.reference, 'failed');
  const second = await b('POST', `/api/webinars/${w.id}/ticket`);
  await pay(second.reference);
  assert.equal((await b('GET', `/api/webinars/${w.id}`)).webinar.seatsLeft, 0);
  assert.equal((await c('POST', `/api/webinars/${w.id}/ticket`)).error.code, 'full');

  const free = await webinar({ priceNgn: 0 });
  assert.equal((await c('POST', `/api/webinars/${free.id}/ticket`)).status, 'registered');
  assert.equal(mails(c.email, 'Your ticket').length, 1);
});

test('two payments for one seat: refunding the extra one keeps the seat', async () => {
  const w = await webinar();
  const m = await member();
  const one = await m('POST', `/api/webinars/${w.id}/ticket`);
  db.run('UPDATE payments SET created_at = ? WHERE reference = ?', inHours(-2), one.reference); // left the page open
  const two = await m('POST', `/api/webinars/${w.id}/ticket`);
  assert.notEqual(one.reference, two.reference);
  await pay(one.reference);
  await pay(two.reference);
  assert.equal((await admin('POST', `/api/admin/payments/${two.reference}/refund`, { reason: 'Paid twice' })).http, 200);
  assert.equal((await m('GET', `/api/webinars/${w.id}`)).webinar.myTicket, true);
  await admin('POST', `/api/admin/payments/${one.reference}/refund`, { reason: 'Full refund' });
  assert.equal((await m('GET', `/api/webinars/${w.id}`)).webinar.myTicket, false);
  // Ticket money belongs to the institute, and refunds reverse it.
  assert.equal(db.get("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_id = ? AND account_id IS NOT NULL", w.id).n, 0);
  assert.equal(db.get("SELECT SUM(amount_ngn) AS n FROM ledger_entries WHERE source_id = ? AND entry_type IN ('sale','refund')", w.id).n, 0);
});

test('changing the time and cancelling tell ticket holders and refund them', async () => {
  const w = await webinar();
  const m = await member();
  await pay((await m('POST', `/api/webinars/${w.id}/ticket`)).reference);
  const full = { title: w.title, description: w.description, startsAt: inHours(72), durationMin: 90, priceNgn: 5000, capacity: 50, joinUrl: MEET, published: true };
  assert.equal((await admin('PATCH', `/api/admin/webinars/${w.id}`, full)).http, 200);
  assert.equal(mails(m.email, 'New time').length, 1);
  assert.equal((await admin('PATCH', `/api/admin/webinars/${w.id}`, { ...full, published: false })).http, 400);
  assert.equal((await admin('PATCH', `/api/admin/webinars/${w.id}`, { ...full, joinUrl: 'javascript:alert(1)' })).http, 400);
  assert.equal((await admin('POST', `/api/admin/webinars/${w.id}/cancel`, { reason: 'The facilitator is ill.' })).refundFailures, 0);
  assert.equal(mails(m.email, 'Cancelled').length, 1);
  assert.equal(db.get("SELECT status FROM payments WHERE subject_id = ?", w.id).status, 'refunded');
  assert.ok(!(await m('GET', '/api/webinars')).upcoming.some((x) => x.id === w.id));
});

test('replays: free with a ticket, on sale to others, never public', async () => {
  const w = await webinar();
  const [holder, later, visitor] = [await member(), await member(), client()];
  await pay((await holder('POST', `/api/webinars/${w.id}/ticket`)).reference);
  const url = 'https://video.example/replay-1';
  assert.equal((await admin('POST', `/api/admin/webinars/${w.id}/replay`, { replayUrl: url, priceNgn: 3000 })).http, 400, 'not before it has finished');
  startsIn(w.id, -300);
  await app.tick();
  assert.equal(db.get('SELECT status FROM events WHERE id = ?', w.id).status, 'ended');
  assert.equal((await later('POST', `/api/webinars/${w.id}/ticket`)).http, 400, 'no replay yet');
  await admin('POST', `/api/admin/webinars/${w.id}/replay`, { replayUrl: url, priceNgn: 3000 });
  assert.equal(mails(holder.email, 'Your replay').length, 1);
  assert.equal((await holder('GET', `/api/webinars/${w.id}/replay`)).replayUrl, url);
  assert.equal((await later('GET', `/api/webinars/${w.id}/replay`)).http, 403);
  const list = await visitor('GET', '/api/webinars');
  assert.ok(list.replays.some((x) => x.id === w.id) && !list.raw.includes('video.example'));
  const buy = await later('POST', `/api/webinars/${w.id}/ticket`);
  assert.equal(db.get('SELECT amount_ngn FROM payments WHERE reference = ?', buy.reference).amount_ngn, 3000);
  await pay(buy.reference);
  assert.equal((await later('GET', `/api/webinars/${w.id}/replay`)).replayUrl, url);
});

test('reminders go out by email a day and an hour before', async () => {
  const w = await webinar({ priceNgn: 0 });
  const m = await member();
  await m('POST', `/api/webinars/${w.id}/ticket`);
  startsIn(w.id, 20 * 60);
  await app.tick(); await app.tick();
  assert.equal(mails(m.email, 'Tomorrow').length, 1);
  assert.match(mails(m.email, 'Tomorrow')[0].body, /Nigeria time/);
  startsIn(w.id, 45);
  await app.tick(); await app.tick();
  assert.equal(mails(m.email, 'Starting soon').length, 1);
});

test('articles: drafts are private, addresses are unique, pictures are public', async () => {
  const up = await admin('POST', '/api/admin/images', PNG, 'image/png');
  assert.equal(up.http, 201, up.raw);
  assert.equal((await admin('POST', '/api/admin/images', PDF, 'image/png')).http, 400);
  const pic = await client()('GET', up.imageUrl);
  assert.equal(pic.http, 200);
  assert.match(pic.headers.get('cache-control'), /immutable/);

  const body = '## Before they arrive\n' + 'Clean the room and warm it early. '.repeat(20);
  const draft = await admin('POST', '/api/admin/articles', { title: 'The first 14 days with your chicks', topic: 'Getting started', body, imageId: up.imageId });
  assert.equal(draft.article.slug, 'the-first-14-days-with-your-chicks');
  const v = client();
  assert.equal((await v('GET', `/api/articles/${draft.article.slug}`)).http, 404);
  assert.equal((await admin('GET', `/api/articles/${draft.article.slug}`)).http, 200, 'admins can preview');
  assert.equal((await admin('PATCH', `/api/admin/articles/${draft.article.id}`, { title: draft.article.title, topic: 'Getting started', body, status: 'published' })).http, 400, 'needs a summary');
  const live = await admin('PATCH', `/api/admin/articles/${draft.article.id}`, { title: draft.article.title, slug: 'First 14 days!', topic: 'Getting started', summary: 'Heat, feed and water.', body, status: 'published' });
  assert.equal(live.article.slug, 'first-14-days');
  assert.equal((await v('GET', '/api/articles/first-14-days')).article.body, body.trim());
  assert.equal((await v('GET', '/api/articles?topic=Feed')).articles.length, 0);
  assert.equal((await admin('POST', '/api/admin/articles', { title: 'Another title', slug: 'first-14-days', topic: 'Feed' })).error.code, 'slug_taken');
});

test('forum: ask, search, reply, mark helpful, report', async () => {
  const [asker, helper, unverified] = [await member('Chidi'), await member('Amina'), await member('New', false)];
  const q = { title: 'My layers stopped laying after I changed feed', section: 'Feed', body: 'I have 80 layers, 32 weeks old.' };
  assert.equal((await unverified('POST', '/api/forum', q)).error.code, 'email_unverified');
  assert.equal((await asker('POST', '/api/forum', { ...q, section: 'Nope' })).http, 400);
  const { question } = await asker('POST', '/api/forum', q);
  assert.equal(question.title, q.title);
  const v = client();
  assert.equal((await v('GET', '/api/forum?q=changed%20layers')).questions.length, 1);
  assert.equal((await v('GET', '/api/forum?section=Health')).questions.length, 0);
  assert.equal((await v('GET', '/api/posts')).posts.length, 0, 'questions stay out of the old feed');

  await admin('POST', '/api/admin/people', { kind: 'facilitator', name: 'Amina Bello', specialty: 'Layers', accountEmail: helper.email });
  const c = await helper('POST', `/api/posts/${question.id}/comments`, { body: 'Change slowly over 7 to 10 days.' });
  assert.equal((await helper('POST', `/api/comments/${c.comment.id}/helpful`)).http, 400);
  assert.deepEqual(await asker('POST', `/api/comments/${c.comment.id}/helpful`).then((r) => [r.helpful, r.helpfulCount]), [true, 1]);
  const { comments } = await asker('GET', `/api/posts/${question.id}/comments`);
  assert.deepEqual([comments[0].helpful, comments[0].helpfulCount, comments[0].fromFacilitator], [true, 1, true]);
  assert.match((await asker('GET', '/api/notifications')).notifications[0].title, /replied to your question/);
  await helper('POST', `/api/posts/${question.id}/save`);
  assert.equal((await helper('GET', '/api/me/questions')).saved.length, 1);
  assert.equal((await asker('GET', '/api/me/questions')).mine.length, 1);

  await helper('POST', '/api/reports', { targetType: 'post', targetId: question.id, reason: 'spam' });
  const rep = (await admin('GET', '/api/admin/reports')).reports.find((r) => r.targetId === question.id);
  assert.ok(rep.targetPreview.startsWith(q.title));
  await admin('POST', `/api/admin/reports/${rep.id}/resolve`, { action: 'remove_content', note: 'Advert.' });
  assert.equal((await v('GET', `/api/forum/${question.id}`)).http, 404);
});

test('e-books: the admin edits and sells them, an unconfirmed email can still buy', async () => {
  const book = { title: 'The first-time layer farmer', description: 'For anyone starting with about 100 laying hens, from budget to first trays.', topic: 'poultry', pages: 64, priceNgn: 3500, chapters: 'Plan your budget\nChoose a site' };
  const { book: b } = await admin('POST', '/api/books', book);
  assert.equal((await admin('POST', `/api/admin/shop/${b.id}/publish`, { publish: true, rightsDeclaration: true })).http, 400, 'needs files');
  await admin('POST', `/api/books/${b.id}/files/book`, PDF, 'application/pdf');
  await admin('POST', `/api/books/${b.id}/files/cover`, PNG, 'image/png');
  assert.equal((await admin('POST', `/api/admin/shop/${b.id}/publish`, { publish: true })).http, 400, 'needs the rights box');
  assert.equal((await admin('POST', `/api/admin/shop/${b.id}/publish`, { publish: true, rightsDeclaration: true })).http, 200);
  assert.equal((await admin('PATCH', `/api/books/${b.id}`, { ...book, priceNgn: 4000 })).book.priceNgn, 4000);
  assert.deepEqual((await client()('GET', `/api/books/${b.id}`)).book.chapters, ['Plan your budget', 'Choose a site']);

  const m = await member('Efe', false);
  assert.equal((await m('GET', `/api/books/${b.id}/download`)).http, 403);
  await pay((await m('POST', `/api/books/${b.id}/buy`)).reference);
  assert.equal((await m('GET', `/api/books/${b.id}/download`)).http, 200);
  assert.equal(mails(m.email, 'Your e-book').length, 1);
  const row = (await admin('GET', '/api/admin/shop')).books.find((x) => x.id === b.id);
  assert.deepEqual([row.sold, row.earnedNgn], [1, 4000]);
});

test('contact, site details, home page and admin pages', async () => {
  const v = client();
  await admin('PUT', '/api/admin/site', { phone: '0800 000 0000', email: 'hello@test.ng', sections: ['Feed', 'Health'] });
  assert.deepEqual([(await v('GET', '/api/site')).phone, (await v('GET', '/api/forum')).sections], ['0800 000 0000', ['Feed', 'Health']]);
  assert.equal((await v('POST', '/api/contact', { name: 'Bola', contact: 'bola@test.ng', message: 'When is the next class?' })).http, 201);
  await v('POST', '/api/contact', { name: 'Robot', contact: 'x@test.ng', message: 'Cheap links here', website: 'http://spam' });
  const { messages } = await admin('GET', '/api/admin/contact');
  assert.equal(messages.length, 1);
  assert.equal(mails('hello@test.ng', 'Bola').length, 1);
  await admin('POST', `/api/admin/contact/${messages[0].id}/done`);
  assert.equal((await v('GET', '/api/home')).http, 200);

  const w = await webinar({ facilitatorFeeNgn: 2000, otherCostsNgn: 500 });
  const m = await member('=Formula');
  await pay((await m('POST', `/api/webinars/${w.id}/ticket`)).reference);
  startsIn(w.id, -300);
  const o = await admin('GET', '/api/admin/institute');
  assert.equal(o.profit.find((x) => x.id === w.id).profitNgn, 5000 - 75 - 2500);
  assert.ok((await admin('GET', '/api/admin/money')).owedNgn >= 2000);
  const sheet = await admin('GET', '/api/admin/members.csv');
  assert.ok(sheet.raw.includes(`"'=Formula"`));
  assert.equal((await admin('GET', '/api/admin/members?q=Formula')).members[0].webinars, 1);
  for (const [method, path] of [['GET', '/api/admin/institute'], ['GET', '/api/admin/webinars'], ['GET', '/api/admin/articles'], ['GET', '/api/admin/people'], ['GET', '/api/admin/shop'], ['GET', '/api/admin/members'], ['GET', '/api/admin/members.csv'], ['GET', '/api/admin/payments.csv'], ['GET', '/api/admin/money'], ['GET', '/api/admin/contact'], ['PUT', '/api/admin/site'], ['POST', '/api/admin/webinars'], ['POST', '/api/admin/articles'], ['POST', '/api/admin/people'], ['POST', `/api/admin/shop/x/publish`]]) {
    assert.equal((await m(method, path)).http, 403, path);
    assert.equal((await v(method, path)).http, 401, path);
  }
});

test('experts: apply, get approved, suggest a class, see their own classes', async () => {
  const c = client();
  const signup = await c('POST', '/api/auth/signup', { name: 'Ada Vet', email: 'ada@test.ng', password: 'correct-horse-9', role: 'specialist', acceptTerms: true });
  const form = { specialty: 'Poultry health', bio: 'I am a vet and I have looked after layers in Ogun for nine years.', location: 'Ogun State', proof: 'My vet licence number is 1234, call Dr Bello.', phone: '0803 555 1111' };
  assert.equal((await c('PUT', '/api/me/expert', form)).http, 403, 'the email must be confirmed first');
  await c('POST', '/api/auth/verify-email', { token: signup.devVerifyLink.split('verify=')[1] });
  assert.equal((await c('PUT', '/api/me/expert', { ...form, phone: '' })).http, 400);
  const someoneElses = (await admin('POST', '/api/admin/images', PNG, 'image/png')).imageId;
  assert.equal((await c('PUT', '/api/me/expert', { ...form, photoId: someoneElses })).http, 400, 'only their own photo');
  const { imageId } = await c('POST', '/api/me/expert/photo', PNG, 'image/png');
  assert.equal((await c('PUT', '/api/me/expert', { ...form, photoId: imageId })).application.status, 'waiting');
  assert.ok(!(await c('GET', '/api/people')).raw.includes('Ada Vet'), 'not public before approval');
  assert.equal((await c('POST', '/api/me/expert/ideas', { title: 'Vaccines made simple', details: 'Which ones, when to give them and what they cost.' })).http, 403);
  for (const [m, p] of [['GET', '/api/admin/experts'], ['POST', `/api/admin/experts/${signup.user.id}/decide`]]) assert.equal((await c(m, p, m === 'POST' ? { approve: true } : undefined)).http, 403, 'nobody approves themselves');

  let [a] = (await admin('GET', '/api/admin/experts')).applications.filter((x) => x.name === 'Ada Vet');
  assert.equal(a.proof, form.proof);
  await new Promise((r) => setTimeout(r, 5));
  await c('PUT', '/api/me/expert', { ...form, photoId: imageId, specialty: 'Vaccines' });
  assert.equal((await admin('POST', `/api/admin/experts/${a.userId}/decide`, { approve: true, sentAt: a.sentAt })).http, 409, 'changed since the admin read it');
  [a] = (await admin('GET', '/api/admin/experts')).applications.filter((x) => x.name === 'Ada Vet');
  assert.equal((await admin('POST', `/api/admin/experts/${a.userId}/decide`, { approve: false, sentAt: a.sentAt })).http, 400, 'a no needs a reason');
  assert.equal((await admin('POST', `/api/admin/experts/${a.userId}/decide`, { approve: true, sentAt: a.sentAt })).http, 200);
  const people = await client()('GET', '/api/people');
  const me = people.people.find((p) => p.name === 'Ada Vet');
  assert.deepEqual([me.specialty, me.checked], ['Vaccines', true]);
  assert.ok(!people.raw.includes('1234') && !people.raw.includes('0803 555'), 'proof and phone stay private');

  // A later change waits for the admin while the approved profile stays up.
  await c('PUT', '/api/me/expert', { ...form, photoId: imageId, specialty: 'Miracle cures' });
  assert.equal((await client()('GET', `/api/people/${me.id}`)).person.specialty, 'Vaccines');
  [a] = (await admin('GET', '/api/admin/experts')).applications.filter((x) => x.name === 'Ada Vet');
  await admin('POST', `/api/admin/experts/${a.userId}/decide`, { approve: false, note: 'We can’t promise cures.', sentAt: a.sentAt });
  const after = await c('GET', '/api/me/expert');
  assert.deepEqual([after.application.status, after.application.note, after.profile.specialty], ['declined', 'We can’t promise cures.', 'Vaccines']);

  assert.equal((await c('POST', '/api/me/expert/ideas', { title: 'Vaccines made simple', details: 'Which ones, when to give them and what they cost.' })).ideas.length, 1);
  const [idea] = (await admin('GET', '/api/admin/experts')).ideas;
  assert.equal(idea.personId, me.id);
  await admin('POST', `/api/admin/ideas/${idea.id}/decide`, { accept: true });
  assert.equal((await c('GET', '/api/me/expert')).ideas[0].status, 'accepted');

  const w = await webinar({ facilitatorId: me.id, facilitatorFeeNgn: 20000, joinUrl: MEET });
  const learner = await member();
  const mine = await c('GET', '/api/me/expert');
  assert.deepEqual([mine.classes[0].id, mine.classes[0].feeNgn, mine.classes[0].joinUrl], [w.id, 20000, MEET]);
  assert.equal((await learner('GET', '/api/me/expert')).classes.length, 0, 'other members see nothing of it');
  assert.ok(!(await learner('GET', `/api/webinars/${w.id}`)).raw.includes(MEET));
  assert.equal((await admin('GET', '/api/admin/members?q=ada')).members[0].type, 'Expert');
});

test('starter articles are added once and obey the same rules as any other', async () => {
  const list = starterArticles();
  assert.ok(list.length >= 8);
  for (const a of list) {
    assert.ok(ARTICLE_TOPICS.includes(a.topic), a.slug);
    assert.ok(a.title.length <= 140 && a.summary.length >= 10 && a.summary.length <= 300 && a.body.length > 2000 && a.body.length < 40_000, a.slug);
  }
  const files = new Map();
  assert.equal(addStarterArticles(db, { put: (id, b) => files.set(id, b) }), list.length);
  assert.equal(files.size, list.length);
  const { articles } = await client()('GET', '/api/articles');
  const first = articles.find((a) => a.slug === list[0].slug);
  await admin('DELETE', `/api/admin/articles/${first.id}`);
  assert.equal(addStarterArticles(db, { put() {} }), 0);
  assert.equal((await client()('GET', `/api/articles/${first.slug}`)).http, 404, 'a deleted one stays deleted');
});
