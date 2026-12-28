import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createMailer } from '../src/mailer.js';

const msg = { to: 'ada@example.com', subject: 'Hello', text: 'Open https://agroinspo.com/?reset=secret-token now' };
function setup(statuses, opts = {}) {
  const db = openDatabase(':memory:');
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const status = statuses[calls.length - 1];
    if (status === 'down') throw new Error('network down');
    return new Response(JSON.stringify({ message: 'x' }), { status });
  };
  const mailer = createMailer(db, { log: false, apiKey: 're_test', production: true, fetchFn, retryMs: 0, ...opts });
  return { db, calls, mailer };
}

test('mail: sends through Resend and hides one-time links in the production outbox', async () => {
  const { db, calls, mailer } = setup([200], { from: 'Agro Inspo <no-reply@agroinspo.com>' });
  assert.equal(await mailer.send(msg), true);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].headers.Authorization, 'Bearer re_test');
  assert.deepEqual(calls[0].body, { from: 'Agro Inspo <no-reply@agroinspo.com>', to: ['ada@example.com'], subject: 'Hello', text: msg.text });
  const { body } = db.get('SELECT body FROM email_outbox');
  assert.ok(!body.includes('secret-token') && body.includes('?reset=[hidden] now'));
});

test('mail: retries temporary failures with the same idempotency key', async () => {
  const { calls, mailer } = setup([429, 'down', 200]);
  assert.equal(await mailer.send(msg), true);
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map((c) => c.headers['Idempotency-Key'])).size, 1);
});

test('mail: failures never throw, and permanent errors are not retried', async () => {
  const denied = setup([403]);
  assert.equal(await denied.mailer.send(msg), false);
  assert.equal(denied.calls.length, 1);
  assert.equal(await setup(['down', 'down', 'down']).mailer.send(msg), false);
});

test('mail: nothing is sent without a key or to demo .test addresses', async () => {
  const noKey = setup([], { apiKey: '' });
  await noKey.mailer.send(msg);
  const demo = setup([]);
  await demo.mailer.send({ ...msg, to: 'tunde@agroinspo.test' });
  assert.equal(noKey.calls.length + demo.calls.length, 0);
});
