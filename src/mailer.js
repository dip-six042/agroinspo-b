// Email delivery through Resend (https://resend.com/docs/api-reference/emails/send-email).
//
// With RESEND_API_KEY set, messages are sent for real. Without it nothing is sent: messages are
// only written to the email_outbox table (and logged in development), so flows can be tested.
//
// send() never throws. A mail failure is logged, and the sign-up or invitation that triggered it
// still succeeds; members can ask for another verification or reset email.
import { newId, now } from './security.js';

const RESEND_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;
const ATTEMPTS = 3;

/** One-time links must not be readable in production logs or the outbox. */
const redact = (text) => text.replace(/([?&](?:verify|reset)=)[^\s&]+/g, '$1[hidden]');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function createMailer(db, { log = true, apiKey, from, production, fetchFn = fetch, retryMs = 1000 } = {}) {
  const key = (apiKey ?? process.env.RESEND_API_KEY ?? '').trim();
  const sender = from || process.env.EMAIL_FROM || 'Agro Inspo <no-reply@agroinspo.com>';
  const isProduction = production ?? process.env.NODE_ENV === 'production';
  if (log && isProduction && !key) console.error('[mail] RESEND_API_KEY is not set: no email will be sent.');

  async function post(id, msg) {
    let reason = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (attempt > 1) await wait(retryMs * (attempt - 1));
      try {
        const res = await fetchFn(RESEND_URL, {
          method: 'POST',
          // The idempotency key stops a retry from sending the same message twice.
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': id },
          body: JSON.stringify({ from: sender, to: [msg.to], subject: msg.subject, text: msg.text }),
          signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (res.ok) return true;
        const body = await res.json().catch(() => ({}));
        reason = `${res.status} ${body.message || ''}`.trim();
        if (res.status !== 429 && res.status < 500) break; // a retry won't fix a bad key, domain or address
      } catch (err) {
        reason = err.message;
      }
    }
    console.error(`[mail] not sent id=${id} subject="${msg.subject}": ${reason}`);
    return false;
  }

  async function send(msg) {
    const id = newId();
    db.run(
      'INSERT INTO email_outbox (id, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?)',
      id, msg.to, msg.subject, isProduction ? redact(msg.text) : msg.text, now()
    );
    if (log && !isProduction) console.log(`[mail] to=${msg.to} subject="${msg.subject}"\n${msg.text}\n`);
    // Demo accounts use the reserved .test domain; sending there would only cause bounces.
    if (!key || /\.test$/i.test(msg.to)) return false;
    return post(id, msg);
  }
  return { send };
}
