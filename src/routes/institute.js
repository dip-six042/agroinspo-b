// The institute site: webinars with a private joining link, articles, the question forum, people, contact and its admin pages.
// Webinars are rows in `events` (institute = 1), so tickets, payments, refunds and reminders are shared with events.js.
import { newId, now } from '../security.js';
import { sniff } from './books.js';
import { csv } from './finance.js';

const MIN = 60_000;
const JOIN_OPENS_MIN = 30;         // the joining link opens this many minutes before the start
const JOIN_CLOSES_MIN = 60;        // and closes this long after the planned end
const CHECKOUT_REUSE_MIN = 30;     // a started payment is reused, and holds its seat, for this long
const PAGE = 20;
export const ARTICLE_TOPICS = ['Getting started', 'Feed', 'Health', 'Housing', 'Money', 'Selling'];
const DEFAULT_SECTIONS = ['Getting started', 'Broilers', 'Layers', 'Feed', 'Health', 'Housing', 'Selling and profit'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const naira = (n) => '₦' + Number(n).toLocaleString('en-NG');
const lines = (s) => String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);
const imageUrl = (id) => (id ? `/api/images/${id}` : '');
const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
/** "Saturday, 23 January 2027 at 10:00 am (Nigeria time)" */
export const nigeriaTime = (iso) => {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Lagos', hour: 'numeric', minute: '2-digit' }).format(d).toLowerCase().replace(/\u202f/g, ' ');
  return `${day} at ${time} (Nigeria time)`;
};

export function registerInstitute(kit) {
  const { db, route, audit, notify, mailer, HttpError, bad, str, oneOf, requireVerified, requireActive, cfg, limit, loadPosts } = kit;
  const ADMIN = { roles: ['admin'] };
  const missing = (what) => new HttpError(404, 'not_found', `This ${what} could not be found.`);

  const setting = (key) => db.get('SELECT value FROM platform_settings WHERE key = ?', key)?.value ?? '';
  const saveSetting = (ctx, key, value) =>
    db.run(
      `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      key, value, ctx.user.id, now()
    );
  const sections = () => kit.parseJson(setting('forum_sections'), null) || DEFAULT_SECTIONS;

  /** Transactional email about something the member bought or signed up for. */
  const mailUser = (userId, subject, text) => {
    const u = db.get("SELECT name, email FROM users WHERE id = ? AND status = 'active'", userId);
    if (u) void mailer.send({ to: u.email, subject, text: `Hi ${u.name},\n\n${text}\n\nAgro Inspo\n${cfg.appUrl}` });
  };

  kit.mailUser = mailUser;

  const whole = (v, name, { min = 0, max = 10_000_000, empty = null } = {}) => {
    if (v === '' || v === null || v === undefined) return empty;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${name} must be a whole number between ${min.toLocaleString('en')} and ${max.toLocaleString('en')}.`);
    return n;
  };
  const link = (v, name) => {
    const s = str(v, name, { max: 500 });
    if (s && !/^https:\/\/[^\s]+$/.test(s)) throw bad(`${name} must start with https://`);
    return s;
  };
  const picture = (id) => {
    if (!id) return null;
    if (!db.get('SELECT 1 FROM site_images WHERE id = ?', String(id))) throw bad('That picture is no longer available. Add it again.');
    return String(id);
  };

  /* =========================================================
     PICTURES
     ========================================================= */
  route('POST', '/api/admin/images', (ctx) => {
    if (!sniff(ctx.rawBody, ctx.contentType)) throw bad('That file isn’t a picture we can read. Use a JPG, PNG or WebP picture.');
    const id = newId();
    cfg.files.put(id, ctx.rawBody);
    db.run('INSERT INTO site_images (id, owner_id, mime, size_bytes, created_at) VALUES (?,?,?,?,?)', id, ctx.user.id, ctx.contentType, ctx.rawBody.length, now());
    return { status: 201, body: { imageId: id, imageUrl: imageUrl(id) } };
  }, { ...ADMIN, raw: { types: IMAGE_TYPES, maxBytes: 5 * 1024 * 1024 } });

  route('GET', '/api/images/:id', (ctx) => {
    const f = db.get('SELECT * FROM site_images WHERE id = ?', ctx.params.id);
    if (!f) throw missing('picture');
    return { file: { buffer: cfg.files.get(f.id), mime: f.mime, filename: `picture.${f.mime.split('/')[1]}`, inline: true, cache: true } };
  });

  /* =========================================================
     PEOPLE
     ========================================================= */
  const personView = (p, admin) => ({
    id: p.id, kind: p.kind, name: p.name, specialty: p.specialty, bio: p.bio, location: p.location, photoUrl: imageUrl(p.photo_id), checked: !!p.checked,
    ...(admin ? { visible: !!p.visible, position: p.position, photoId: p.photo_id, accountEmail: p.user_id ? db.get('SELECT email FROM users WHERE id = ?', p.user_id)?.email ?? '' : '' } : {})
  });
  const people = () => db.all('SELECT * FROM people WHERE visible = 1 ORDER BY position, created_at').map((p) => personView(p));

  route('GET', '/api/people', () => ({ people: people() }));
  route('GET', '/api/people/:id', (ctx) => {
    const p = db.get('SELECT * FROM people WHERE id = ?', ctx.params.id);
    if (!p || (!p.visible && ctx.user?.role !== 'admin')) throw missing('person');
    return {
      person: personView(p),
      webinars: webinars("e.facilitator_id = :who AND e.published = 1 AND e.status IN ('scheduled','live')", { who: p.id }, 'e.starts_at', ctx.user).filter((w) => w.state !== 'ended')
    };
  });

  route('GET', '/api/admin/people', () => ({ people: db.all('SELECT * FROM people ORDER BY kind, position, created_at').map((p) => personView(p, true)) }), ADMIN);
  const parsePerson = (b) => {
    const accountEmail = str(b.accountEmail, 'Member email', { max: 254 }).toLowerCase();
    const account = accountEmail ? db.get('SELECT id FROM users WHERE email = ?', accountEmail) : null;
    if (accountEmail && !account) throw bad('No member has that email address. They need to create an account first.');
    return [
      oneOf(b.kind, ['facilitator', 'team'], 'Type'), str(b.name, 'Name', { min: 2, max: 80 }), str(b.specialty, 'What they do', { max: 120 }), str(b.bio, 'Bio', { max: 1500 }),
      str(b.location, 'State', { max: 80 }), picture(b.photoId), account?.id ?? null, b.checked === true ? 1 : 0, b.visible === false ? 0 : 1, whole(b.position, 'Order', { max: 999, empty: 0 })
    ];
  };
  route('POST', '/api/admin/people', (ctx) => {
    const id = newId();
    db.run('INSERT INTO people (kind, name, specialty, bio, location, photo_id, user_id, checked, visible, position, id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ...parsePerson(ctx.body), id, now(), now());
    audit(ctx, 'person.created', 'person', id);
    return { status: 201, body: { person: personView(db.get('SELECT * FROM people WHERE id = ?', id), true) } };
  }, ADMIN);
  route('PATCH', '/api/admin/people/:id', (ctx) => {
    if (!db.get('SELECT 1 FROM people WHERE id = ?', ctx.params.id)) throw missing('person');
    db.run('UPDATE people SET kind=?, name=?, specialty=?, bio=?, location=?, photo_id=?, user_id=?, checked=?, visible=?, position=?, updated_at=? WHERE id=?', ...parsePerson(ctx.body), now(), ctx.params.id);
    audit(ctx, 'person.updated', 'person', ctx.params.id);
    return { person: personView(db.get('SELECT * FROM people WHERE id = ?', ctx.params.id), true) };
  }, ADMIN);
  route('DELETE', '/api/admin/people/:id', (ctx) => {
    if (db.get('SELECT 1 FROM events WHERE facilitator_id = ?', ctx.params.id)) throw bad('This person is on a webinar. Hide them instead of deleting them.');
    if (!db.run('DELETE FROM people WHERE id = ?', ctx.params.id).changes) throw missing('person');
    audit(ctx, 'person.deleted', 'person', ctx.params.id);
    return { ok: true };
  }, ADMIN);

  /* =========================================================
     WEBINARS
     ========================================================= */
  const SELECT = `
    SELECT e.*, p.name AS f_name, p.specialty AS f_specialty, p.bio AS f_bio, p.photo_id AS f_photo, p.visible AS f_visible,
      (SELECT COUNT(*) FROM event_registrations r WHERE r.event_id = e.id AND r.status = 'registered') AS registered_count,
      (SELECT status FROM event_registrations r WHERE r.event_id = e.id AND r.user_id = :viewer) AS my_status
    FROM events e LEFT JOIN people p ON p.id = e.facilitator_id`;
  const endOf = (e) => new Date(e.starts_at).getTime() + e.duration_min * MIN;
  const stateOf = (e) => {
    if (e.status === 'cancelled') return 'cancelled';
    if (e.status === 'ended' || Date.now() >= endOf(e)) return 'ended';
    return e.status === 'live' || Date.now() >= new Date(e.starts_at).getTime() ? 'live' : 'upcoming';
  };
  kit.webinarState = stateOf;
  const webinarView = (e, viewer) => {
    const admin = viewer?.role === 'admin';
    const start = new Date(e.starts_at).getTime();
    return {
      id: e.id, title: e.title, description: e.description, outline: lines(e.outline), startsAt: e.starts_at, endsAt: new Date(endOf(e)).toISOString(),
      durationMin: e.duration_min, priceNgn: e.price_ngn, capacity: e.capacity, seatsLeft: e.capacity ? Math.max(0, e.capacity - e.registered_count) : null,
      imageUrl: imageUrl(e.image_id), recording: !!e.recording, state: stateOf(e),
      facilitator: e.facilitator_id ? { id: e.facilitator_id, name: e.f_name, specialty: e.f_specialty, bio: e.f_bio, photoUrl: imageUrl(e.f_photo), visible: !!e.f_visible } : null,
      myTicket: e.my_status === 'registered', joinOpensAt: new Date(start - JOIN_OPENS_MIN * MIN).toISOString(),
      replayReady: !!e.replay_published && !!e.replay_url, replayPriceNgn: e.replay_price_ngn,
      ...(admin ? {
        published: !!e.published, joinUrl: e.join_url, imageId: e.image_id, facilitatorId: e.facilitator_id, replayUrl: e.replay_url, sold: e.registered_count,
        facilitatorFeeNgn: e.facilitator_fee_ngn, facilitatorPaid: !!e.facilitator_paid, otherCostsNgn: e.other_costs_ngn
      } : {})
    };
  };
  const webinars = (where, params, order, viewer, max = 60) =>
    db.all(`${SELECT} WHERE e.institute = 1 AND ${where} ORDER BY ${order} LIMIT ${max}`, { viewer: viewer?.id ?? '', ...params }).map((e) => webinarView(e, viewer));
  const upcoming = (viewer) => webinars("e.published = 1 AND e.status IN ('scheduled','live')", {}, 'e.starts_at', viewer).filter((w) => w.state !== 'ended');
  const getWebinar = (id, viewer) => {
    const e = db.get(`${SELECT} WHERE e.institute = 1 AND e.id = :id`, { id, viewer: viewer?.id ?? '' });
    if (!e || (!e.published && viewer?.role !== 'admin')) throw missing('webinar');
    return e;
  };
  const ticketUrl = (id) => `${cfg.appUrl}/webinars/${id}/ticket`;

  route('GET', '/api/webinars', (ctx) => ({
    upcoming: upcoming(ctx.user),
    replays: webinars("e.published = 1 AND e.status != 'cancelled' AND e.replay_published = 1 AND e.replay_url != '' AND (e.replay_price_ngn IS NOT NULL OR EXISTS (SELECT 1 FROM event_registrations r WHERE r.event_id = e.id AND r.user_id = :viewer AND r.status = 'registered'))",
      {}, 'e.starts_at DESC', ctx.user)
  }));
  route('GET', '/api/webinars/:id', (ctx) => ({ webinar: webinarView(getWebinar(ctx.params.id, ctx.user), ctx.user) }));
  route('GET', '/api/me/webinars', (ctx) => ({
    webinars: webinars("e.id IN (SELECT event_id FROM event_registrations WHERE user_id = :viewer AND status = 'registered')", {}, 'e.starts_at DESC', ctx.user)
  }), { auth: true });

  /** Takes a seat, or buys the replay once the class is over. Free ones are confirmed at once. */
  route('POST', '/api/webinars/:id/ticket', async (ctx) => {
    requireActive(ctx);
    const e = getWebinar(ctx.params.id, ctx.user);
    if (e.my_status === 'registered') return { status: 'registered' };
    const state = stateOf(e);
    if (state === 'cancelled') throw bad('This webinar was cancelled.');
    const replay = state === 'ended';
    if (replay && (!e.replay_published || e.replay_price_ngn === null)) throw bad('This webinar has finished and the replay is not on sale.');
    if (ctx.body.phone) db.run('UPDATE users SET phone = ?, updated_at = ? WHERE id = ?', phoneOf(ctx.body.phone, bad), now(), ctx.user.id);
    const price = replay ? e.replay_price_ngn : e.price_ngn;

    if (!replay && e.capacity) {
      // Someone on the payment page holds their seat for a while, so the last seat isn't sold twice.
      const held = db.get(
        `SELECT COUNT(*) AS n FROM event_registrations r JOIN payments p ON p.id = r.payment_id
         WHERE r.event_id = ? AND r.status = 'pending_payment' AND r.user_id != ? AND p.status IN ('initiated','pending') AND p.created_at > ?`,
        e.id, ctx.user.id, new Date(Date.now() - CHECKOUT_REUSE_MIN * MIN).toISOString()).n;
      if (e.registered_count + held >= e.capacity) throw new HttpError(409, 'full', 'All the seats are taken.');
    }
    const register = (status, paymentId) => db.run(
      `INSERT INTO event_registrations (event_id, user_id, status, payment_id, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(event_id, user_id) DO UPDATE SET status = excluded.status, payment_id = excluded.payment_id`,
      e.id, ctx.user.id, status, paymentId, now());
    if (!price) {
      register('registered', null);
      kit.ticketConfirmed({ eventId: e.id, userId: ctx.user.id });
      return { status: 'registered' };
    }
    const open = db.get(
      `SELECT * FROM payments WHERE user_id = ? AND purpose = 'event_ticket' AND subject_id = ? AND status = 'pending' AND amount_ngn = ? AND checkout_url != '' AND created_at > ? ORDER BY created_at DESC`,
      ctx.user.id, e.id, price, new Date(Date.now() - CHECKOUT_REUSE_MIN * MIN).toISOString());
    const payment = open || await kit.createPayment({
      user: ctx.user, purpose: 'event_ticket', subjectId: e.id, amountNgn: price, description: `${replay ? 'Replay' : 'Webinar'}: ${e.title}`, returnPath: `webinar:${e.id}`
    });
    // A free seat or a finished payment may have arrived while the payment company was answering.
    const mine = db.get('SELECT status FROM event_registrations WHERE event_id = ? AND user_id = ?', e.id, ctx.user.id);
    if (mine?.status !== 'registered') register('pending_payment', payment.id);
    return { status: 'pending_payment', checkoutUrl: payment.checkout_url, reference: payment.reference };
  }, { auth: true });

  /** Tells the member their seat (or replay) is ready. events.js calls this when a payment succeeds. */
  kit.ticketConfirmed = ({ eventId, userId }) => {
    const e = db.get('SELECT * FROM events WHERE id = ?', eventId);
    if (!e?.institute) return false;
    if (stateOf(e) === 'ended' && !e.replay_published) {
      notify(userId, 'event', 'Payment received', `${e.title} has finished. We’ll tell you when the replay is ready.`, `webinar:${e.id}`);
    } else if (stateOf(e) === 'ended') {
      notify(userId, 'event', 'Your replay is ready', e.title, `webinar:${e.id}`);
      mailUser(userId, `Your replay: ${e.title}`, `You can now watch “${e.title}”.\n\nWatch it here:\n${ticketUrl(e.id)}`);
    } else {
      notify(userId, 'event', 'Your seat is saved', e.title, `webinar:${e.id}`);
      mailUser(userId, `Your ticket: ${e.title}`, `Your seat is saved for “${e.title}”.\n\n${nigeriaTime(e.starts_at)}\n\nOpen your ticket to join. The button opens ${JOIN_OPENS_MIN} minutes before we start:\n${ticketUrl(e.id)}`);
    }
    return true;
  };

  const hasTicket = (e, user) => user.role === 'admin' || !!db.get("SELECT 1 FROM event_registrations WHERE event_id = ? AND user_id = ? AND status = 'registered'", e.id, user.id);

  /** The only way a member can get the Zoom or Meet address: with a ticket, from 30 minutes before the start. */
  route('POST', '/api/webinars/:id/join', (ctx) => {
    requireActive(ctx);
    const e = getWebinar(ctx.params.id, ctx.user);
    if (!hasTicket(e, ctx.user)) throw new HttpError(403, 'not_registered', 'You need a ticket to join this webinar.');
    if (e.status === 'cancelled') throw bad('This webinar was cancelled.');
    if (e.status === 'ended' || Date.now() > endOf(e) + JOIN_CLOSES_MIN * MIN) throw bad('This webinar has finished.');
    if (Date.now() < new Date(e.starts_at).getTime() - JOIN_OPENS_MIN * MIN) throw new HttpError(409, 'too_early', `The joining link opens ${JOIN_OPENS_MIN} minutes before we start.`);
    if (!e.join_url) throw new HttpError(409, 'no_link', 'The joining link isn’t ready yet. Try again in a few minutes.');
    db.run('UPDATE event_registrations SET joined_at = COALESCE(joined_at, ?), recording_consent_at = COALESCE(recording_consent_at, ?) WHERE event_id = ? AND user_id = ?',
      now(), e.recording ? now() : null, e.id, ctx.user.id);
    return { joinUrl: e.join_url };
  }, { auth: true });

  route('GET', '/api/webinars/:id/replay', (ctx) => {
    const e = getWebinar(ctx.params.id, ctx.user);
    if (!hasTicket(e, ctx.user)) throw new HttpError(403, 'not_registered', 'Buy the replay to watch it.');
    if (!e.replay_published || !e.replay_url) throw new HttpError(404, 'not_found', 'The replay isn’t ready yet.');
    return { replayUrl: e.replay_url };
  }, { auth: true });

  /* ----- admin ----- */
  route('GET', '/api/admin/webinars', (ctx) => ({ webinars: webinars('1=1', {}, 'e.starts_at DESC', ctx.user, 200) }), ADMIN);

  const parseWebinar = (b, existing) => {
    const d = {
      title: str(b.title, 'Title', { min: 5, max: 140 }), description: str(b.description, 'Short description', { min: 10, max: 2000 }), outline: str(b.outline, 'What people will learn', { max: 3000 }),
      durationMin: whole(b.durationMin, 'Length', { min: 15, max: 480 }), priceNgn: whole(b.priceNgn, 'Price', { max: 1_000_000, empty: 0 }), capacity: whole(b.capacity, 'Seats', { min: 1, max: 10_000 }),
      joinUrl: link(b.joinUrl, 'Joining link'), imageId: picture(b.imageId), recording: b.recording === true ? 1 : 0, published: b.published === true ? 1 : 0,
      facilitatorId: b.facilitatorId ? String(b.facilitatorId) : null, fee: whole(b.facilitatorFeeNgn, 'Expert fee', { empty: 0 }), paid: b.facilitatorPaid === true ? 1 : 0, costs: whole(b.otherCostsNgn, 'Other costs', { empty: 0 })
    };
    if (d.durationMin === null) throw bad('Choose how long the webinar is.');
    if (d.priceNgn > 0 && d.priceNgn < 100) throw bad('Paid tickets must cost at least ₦100. Use 0 for a free webinar.');
    if (d.facilitatorId && !db.get("SELECT 1 FROM people WHERE id = ? AND kind = 'facilitator'", d.facilitatorId)) throw bad('Choose an expert from the list.');
    const start = new Date(String(b.startsAt || ''));
    if (Number.isNaN(start.getTime())) throw bad('Choose the date and start time.');
    d.startsAt = start.toISOString();
    if (d.startsAt !== existing?.starts_at && start.getTime() < Date.now()) throw bad('The webinar must start in the future.');
    return d;
  };

  route('POST', '/api/admin/webinars', (ctx) => {
    const d = parseWebinar(ctx.body);
    const id = newId();
    db.run(
      `INSERT INTO events (id, host_id, title, description, topic, speakers, starts_at, duration_min, capacity, price_ngn, recording, replay_access, room_id, created_at, updated_at,
         institute, published, join_url, outline, image_id, facilitator_id, facilitator_fee_ngn, facilitator_paid, other_costs_ngn)
       VALUES (?,?,?,?, 'poultry', '', ?,?,?,?,?, 'registrants', '', ?,?, 1, ?,?,?,?,?,?,?,?)`,
      id, ctx.user.id, d.title, d.description, d.startsAt, d.durationMin, d.capacity, d.priceNgn, d.recording, now(), now(),
      d.published, d.joinUrl, d.outline, d.imageId, d.facilitatorId, d.fee, d.paid, d.costs
    );
    audit(ctx, 'webinar.created', 'event', id, { priceNgn: d.priceNgn, published: !!d.published });
    return { status: 201, body: { webinar: webinarView(getWebinar(id, ctx.user), ctx.user) } };
  }, ADMIN);

  route('PATCH', '/api/admin/webinars/:id', (ctx) => {
    const e = getWebinar(ctx.params.id, ctx.user);
    const d = parseWebinar(ctx.body, e);
    const over = stateOf(e) === 'ended' || e.status === 'cancelled';
    if (over && (d.startsAt !== e.starts_at || d.durationMin !== e.duration_min)) throw bad('The date can’t be changed after the webinar has finished.');
    if (e.registered_count && !d.published) throw bad('People already have tickets, so this webinar can’t go back to draft. Cancel it instead.');
    if (d.capacity !== null && d.capacity < e.registered_count) throw bad(`${e.registered_count} seats are already taken.`);
    db.run(
      `UPDATE events SET title=?, description=?, starts_at=?, duration_min=?, capacity=?, price_ngn=?, recording=?, published=?, join_url=?, outline=?, image_id=?, facilitator_id=?,
         facilitator_fee_ngn=?, facilitator_paid=?, other_costs_ngn=?, updated_at=? WHERE id=?`,
      d.title, d.description, d.startsAt, d.durationMin, d.capacity, d.priceNgn, d.recording, d.published, d.joinUrl, d.outline, d.imageId, d.facilitatorId, d.fee, d.paid, d.costs, now(), e.id
    );
    if (d.startsAt !== e.starts_at) {
      db.run('UPDATE event_registrations SET reminded_24h = 0, reminded_1h = 0 WHERE event_id = ?', e.id);
      for (const r of db.all("SELECT user_id FROM event_registrations WHERE event_id = ? AND status = 'registered'", e.id)) {
        notify(r.user_id, 'event', 'A webinar time has changed', `${d.title} is now on ${nigeriaTime(d.startsAt)}.`, `webinar:${e.id}`);
        mailUser(r.user_id, `New time: ${d.title}`, `“${d.title}” has a new time:\n\n${nigeriaTime(d.startsAt)}\n\nYour ticket still works:\n${ticketUrl(e.id)}`);
      }
    }
    audit(ctx, 'webinar.updated', 'event', e.id);
    return { webinar: webinarView(getWebinar(e.id, ctx.user), ctx.user) };
  }, ADMIN);

  route('DELETE', '/api/admin/webinars/:id', (ctx) => {
    const e = getWebinar(ctx.params.id, ctx.user);
    if (e.published || db.get("SELECT 1 FROM payments WHERE purpose = 'event_ticket' AND subject_id = ?", e.id)) throw bad('Only a draft nobody has paid for can be deleted. Cancel the webinar instead.');
    db.run('DELETE FROM events WHERE id = ?', e.id);
    audit(ctx, 'webinar.deleted', 'event', e.id, { title: e.title });
    return { ok: true };
  }, ADMIN);

  route('POST', '/api/admin/webinars/:id/cancel', async (ctx) => {
    const e = getWebinar(ctx.params.id, ctx.user);
    if (['ended', 'cancelled'].includes(stateOf(e))) throw bad('This webinar can’t be cancelled.');
    const reason = str(ctx.body.reason, 'Reason', { min: 5, max: 500 });
    const holders = db.all("SELECT user_id, payment_id FROM event_registrations WHERE event_id = ? AND status = 'registered'", e.id);
    const refundFailures = await kit.cancelEvent(ctx, e, reason);
    for (const h of holders)
      mailUser(h.user_id, `Cancelled: ${e.title}`, `We have had to cancel “${e.title}”.\n\n${reason}${h.payment_id ? '\n\nWe are refunding your ticket in full. It can take a few working days to reach your account.' : ''}`);
    return { ok: true, refundFailures };
  }, ADMIN);

  route('POST', '/api/admin/webinars/:id/replay', (ctx) => {
    const e = getWebinar(ctx.params.id, ctx.user);
    if (stateOf(e) !== 'ended') throw bad('Add the replay after the webinar has finished.');
    const url = link(ctx.body.replayUrl, 'Replay link');
    const price = whole(ctx.body.priceNgn, 'Replay price', { max: 1_000_000 });
    if (price !== null && price > 0 && price < 100) throw bad('The replay must cost at least ₦100, or 0 to make it free.');
    const publish = !!url;
    db.run("UPDATE events SET status = 'ended', ended_at = COALESCE(ended_at, ?), recording = 1, replay_url = ?, replay_published = ?, replay_price_ngn = ?, updated_at = ? WHERE id = ?", now(), url, publish ? 1 : 0, price, now(), e.id);
    if (publish && !e.replay_published)
      for (const r of db.all("SELECT user_id FROM event_registrations WHERE event_id = ? AND status = 'registered'", e.id)) kit.ticketConfirmed({ eventId: e.id, userId: r.user_id });
    audit(ctx, 'webinar.replay', 'event', e.id, { published: publish });
    return { webinar: webinarView(getWebinar(e.id, ctx.user), ctx.user) };
  }, ADMIN);

  route('GET', '/api/admin/webinars/:id/people', (ctx) => {
    const e = getWebinar(ctx.params.id, ctx.user);
    return {
      people: db.all(
        `SELECT u.id, u.name, u.email, u.phone, r.joined_at AS joinedAt, r.created_at AS createdAt, COALESCE(p.amount_ngn - p.refunded_ngn, 0) AS paidNgn
         FROM event_registrations r JOIN users u ON u.id = r.user_id LEFT JOIN payments p ON p.id = r.payment_id
         WHERE r.event_id = ? AND r.status = 'registered' ORDER BY r.created_at`, e.id)
    };
  }, ADMIN);

  // Nobody presses "end" on a Zoom class, so finished ones are closed here.
  kit.ticks.push(() => {
    for (const e of db.all("SELECT * FROM events WHERE institute = 1 AND status IN ('scheduled','live') AND starts_at < ?", now()))
      if (Date.now() > endOf(e) + JOIN_CLOSES_MIN * MIN) db.run("UPDATE events SET status = 'ended', ended_at = ?, updated_at = ? WHERE id = ?", now(), now(), e.id);
  });

  /* =========================================================
     ARTICLES
     ========================================================= */
  const articleView = (a, full) => ({
    id: a.id, slug: a.slug, title: a.title, topic: a.topic, summary: a.summary, byline: a.byline, imageUrl: imageUrl(a.image_id), status: a.status, publishedAt: a.published_at, updatedAt: a.updated_at,
    minutes: Math.max(1, Math.round(a.body.split(/\s+/).filter(Boolean).length / 200)), ...(full ? { body: a.body, imageId: a.image_id } : {})
  });
  const articles = (max = 100) => db.all("SELECT * FROM articles WHERE status = 'published' ORDER BY published_at DESC LIMIT ?", max).map((a) => articleView(a));

  route('GET', '/api/articles', (ctx) => {
    const topic = ctx.query.get('topic');
    return { topics: ARTICLE_TOPICS, articles: articles().filter((a) => !topic || a.topic === topic) };
  });
  route('GET', '/api/articles/:slug', (ctx) => {
    const a = db.get('SELECT * FROM articles WHERE slug = ?', ctx.params.slug);
    if (!a || (a.status !== 'published' && ctx.user?.role !== 'admin')) throw missing('article');
    return { article: articleView(a, true), next: upcoming(ctx.user)[0] ?? null };
  });
  route('GET', '/api/admin/articles', () => ({ articles: db.all('SELECT * FROM articles ORDER BY updated_at DESC LIMIT 500').map((a) => articleView(a, true)) }), ADMIN);

  const parseArticle = (b, id) => {
    const status = oneOf(b.status || 'draft', ['draft', 'published'], 'Status');
    const live = status === 'published';
    const title = str(b.title, 'Title', { min: 5, max: 140 });
    const slug = slugify(str(b.slug, 'Page address', { max: 120 }) || title);
    if (!slug) throw bad('Type a page address using letters and numbers.');
    if (db.get('SELECT 1 FROM articles WHERE slug = ? AND id != ?', slug, id)) throw new HttpError(409, 'slug_taken', 'Another article already uses that page address. Change it a little.');
    return { title, slug, status, topic: oneOf(b.topic, ARTICLE_TOPICS, 'Topic'), summary: str(b.summary, 'Short summary', { min: live ? 10 : 0, max: 300 }), body: str(b.body, 'Article', { min: live ? 100 : 0, max: 40_000 }), byline: str(b.byline, 'Written by', { max: 80 }) || 'Agro Inspo team', imageId: picture(b.imageId) };
  };
  route('POST', '/api/admin/articles', (ctx) => {
    const id = newId();
    const d = parseArticle(ctx.body, id);
    db.run('INSERT INTO articles (id, slug, title, topic, summary, body, byline, image_id, status, created_by, published_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, d.slug, d.title, d.topic, d.summary, d.body, d.byline, d.imageId, d.status, ctx.user.id, d.status === 'published' ? now() : null, now(), now());
    audit(ctx, `article.${d.status === 'published' ? 'published' : 'created'}`, 'article', id);
    return { status: 201, body: { article: articleView(db.get('SELECT * FROM articles WHERE id = ?', id), true) } };
  }, ADMIN);
  route('PATCH', '/api/admin/articles/:id', (ctx) => {
    const a = db.get('SELECT * FROM articles WHERE id = ?', ctx.params.id);
    if (!a) throw missing('article');
    const d = parseArticle(ctx.body, a.id);
    db.run('UPDATE articles SET slug=?, title=?, topic=?, summary=?, body=?, byline=?, image_id=?, status=?, published_at=COALESCE(published_at, ?), updated_at=? WHERE id=?',
      d.slug, d.title, d.topic, d.summary, d.body, d.byline, d.imageId, d.status, d.status === 'published' ? now() : null, now(), a.id);
    if (d.status !== a.status) audit(ctx, d.status === 'published' ? 'article.published' : 'article.unpublished', 'article', a.id);
    return { article: articleView(db.get('SELECT * FROM articles WHERE id = ?', a.id), true) };
  }, ADMIN);
  route('DELETE', '/api/admin/articles/:id', (ctx) => {
    const a = db.get('SELECT title FROM articles WHERE id = ?', ctx.params.id);
    if (!a) throw missing('article');
    db.run('DELETE FROM articles WHERE id = ?', ctx.params.id);
    audit(ctx, 'article.deleted', 'article', ctx.params.id, { title: a.title });
    return { ok: true };
  }, ADMIN);

  /* =========================================================
     FORUM  (replies, saving, reports and photos use the existing /api/posts and /api/reports routes)
     ========================================================= */
  const questions = (viewer, where = [], params = {}, max = PAGE) =>
    loadPosts(viewer?.id, ["p.kind = 'question'", ...where].join(' AND '), params, max).map(({ kind, topic, isSponsored, authorScreenedForTopic, ...q }) => q);

  route('GET', '/api/forum', (ctx) => {
    const q = ctx.query;
    const where = [];
    const params = {};
    if (q.get('section')) (where.push('p.section = :section'), (params.section = q.get('section')));
    const words = String(q.get('q') || '').slice(0, 80).replace(/[%_]/g, '').split(/\s+/).filter(Boolean).slice(0, 6);
    words.forEach((w, i) => (where.push(`(p.title LIKE :w${i} OR p.body LIKE :w${i})`), (params[`w${i}`] = `%${w}%`)));
    if (q.get('before')) (where.push('p.created_at < :before'), (params.before = q.get('before')));
    const rows = questions(ctx.user, where, params);
    return { sections: sections(), questions: rows.slice(0, PAGE), nextBefore: rows.length > PAGE ? rows[PAGE - 1].createdAt : null };
  });
  route('GET', '/api/forum/:id', (ctx) => {
    const [question] = questions(ctx.user, ['p.id = :id'], { id: ctx.params.id }, 1);
    if (!question) throw missing('question');
    return { question };
  });
  route('GET', '/api/me/questions', (ctx) => ({
    mine: questions(ctx.user, ['p.author_id = :viewer'], {}, 50).slice(0, 50),
    saved: questions(ctx.user, ['p.id IN (SELECT post_id FROM post_saves WHERE user_id = :viewer)'], {}, 50).slice(0, 50)
  }), { auth: true });

  route('POST', '/api/forum', (ctx) => {
    requireVerified(ctx);
    if (!limit(`post:${ctx.user.id}`, 10, 60 * MIN)) throw new HttpError(429, 'rate_limited', 'You can post up to 10 questions an hour.');
    const title = str(ctx.body.title, 'Your question', { min: 10, max: 160 });
    const section = oneOf(ctx.body.section, sections(), 'Section');
    const body = str(ctx.body.body, 'More details', { max: 5000 });
    const photo = ctx.body.photoId ? db.get('SELECT id FROM post_photos WHERE id = ? AND owner_id = ? AND post_id IS NULL', String(ctx.body.photoId), ctx.user.id) : null;
    if (ctx.body.photoId && !photo) throw bad('That photo is no longer available. Add it again.');
    const id = newId();
    db.tx(() => {
      db.run("INSERT INTO posts (id, author_id, topic, body, image_url, kind, title, section, created_at, updated_at) VALUES (?,?, 'poultry', ?,?, 'question', ?,?,?,?)",
        id, ctx.user.id, body, photo ? `/api/post-photos/${photo.id}` : '', title, section, now(), now());
      if (photo) db.run('UPDATE post_photos SET post_id = ? WHERE id = ?', id, photo.id);
    });
    return { status: 201, body: { question: questions(ctx.user, ['p.id = :id'], { id }, 1)[0] } };
  }, { auth: true });

  route('POST', '/api/comments/:id/helpful', (ctx) => {
    requireActive(ctx);
    const c = db.get("SELECT * FROM comments WHERE id = ? AND status = 'published'", ctx.params.id);
    if (!c) throw new HttpError(404, 'not_found', 'This reply no longer exists.');
    if (c.author_id === ctx.user.id) throw bad('You can’t mark your own reply as helpful.');
    const had = db.run('DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ?', c.id, ctx.user.id).changes;
    if (!had) db.run('INSERT INTO comment_likes (comment_id, user_id, created_at) VALUES (?,?,?)', c.id, ctx.user.id, now());
    return { helpful: !had, helpfulCount: db.get('SELECT COUNT(*) AS n FROM comment_likes WHERE comment_id = ?', c.id).n };
  }, { auth: true });

  /* =========================================================
     SITE DETAILS, HOME PAGE, CONTACT
     ========================================================= */
  const SITE_KEYS = { phone: 60, email: 254, address: 300, policies: 40_000 };
  route('GET', '/api/site', () => ({ ...Object.fromEntries(Object.keys(SITE_KEYS).map((k) => [k, setting(`site_${k}`)])), sections: sections() }));

  route('GET', '/api/home', (ctx) => {
    const books = db.get("SELECT COUNT(*) AS n, MIN(price_ngn) AS low FROM books WHERE status = 'published'");
    const arts = articles();
    return {
      webinars: upcoming(ctx.user).slice(0, 3), webinarCount: upcoming(ctx.user).length, articles: arts.slice(0, 4), articleCount: arts.length,
      books: { count: books.n, fromNgn: books.low }, questions: questions(ctx.user, [], {}, 4).slice(0, 4), people: people().filter((p) => p.kind === 'facilitator').slice(0, 6)
    };
  });

  route('PUT', '/api/admin/site', (ctx) => {
    const b = ctx.body;
    db.tx(() => {
      for (const [k, max] of Object.entries(SITE_KEYS)) if (b[k] !== undefined) saveSetting(ctx, `site_${k}`, str(b[k], k[0].toUpperCase() + k.slice(1), { max }));
      if (b.sections !== undefined) {
        const list = Array.isArray(b.sections) ? [...new Set(b.sections.map((s) => str(s, 'Section', { min: 2, max: 40 })))] : [];
        if (!list.length || list.length > 20) throw bad('Add between 1 and 20 sections.');
        saveSetting(ctx, 'forum_sections', JSON.stringify(list));
      }
      audit(ctx, 'site.updated', 'settings', 'site', { keys: Object.keys(b) });
    });
    return { ok: true };
  }, ADMIN);

  route('POST', '/api/contact', (ctx) => {
    if (ctx.body.website) return { ok: true }; // a hidden box only robots fill in
    const name = str(ctx.body.name, 'Your name', { min: 2, max: 80 });
    const contact = str(ctx.body.contact, 'Email or phone number', { min: 6, max: 120 });
    const message = str(ctx.body.message, 'Your message', { min: 10, max: 3000 });
    db.run('INSERT INTO contact_messages (id, name, contact, message, created_at) VALUES (?,?,?,?,?)', newId(), name, contact, message, now());
    const to = setting('site_email');
    if (to) void mailer.send({ to, subject: `Website message from ${name.replace(/[\r\n]+/g, ' ')}`, text: `${message}\n\n${name}\n${contact}` });
    return { status: 201, body: { ok: true } };
  }, { rate: [5, 10 * MIN] });
  route('GET', '/api/admin/contact', () => ({
    messages: db.all('SELECT * FROM contact_messages ORDER BY done_at IS NOT NULL, created_at DESC LIMIT 200').map((m) => ({ id: m.id, name: m.name, contact: m.contact, message: m.message, done: !!m.done_at, createdAt: m.created_at }))
  }), ADMIN);
  route('POST', '/api/admin/contact/:id/done', (ctx) => {
    if (!db.run('UPDATE contact_messages SET done_at = ? WHERE id = ?', ctx.body.done === false ? null : now(), ctx.params.id).changes) throw missing('message');
    return { ok: true };
  }, ADMIN);

  /* =========================================================
     E-BOOKS (the shop itself is in books.js)
     ========================================================= */
  const shop = () => db.all(
    `SELECT b.*, (SELECT COUNT(*) FROM book_purchases p WHERE p.book_id = b.id AND p.status = 'paid') AS sold,
       (SELECT COALESCE(SUM(y.amount_ngn - y.refunded_ngn), 0) FROM book_purchases p JOIN payments y ON y.id = p.payment_id WHERE p.book_id = b.id AND y.status IN ('successful','partially_refunded')) AS earned
     FROM books b ORDER BY b.created_at DESC`
  ).map((b) => ({
    id: b.id, title: b.title, subtitle: b.subtitle, description: b.description, chapters: b.chapters, pages: b.pages, priceNgn: b.price_ngn, status: b.status,
    hasCover: !!b.cover_file_id, hasSample: !!b.sample_file_id, hasFile: !!b.book_file_id, sold: b.sold, earnedNgn: b.earned, updatedAt: b.updated_at
  }));
  route('GET', '/api/admin/shop', () => ({ books: shop() }), ADMIN);
  route('POST', '/api/admin/shop/:id/publish', (ctx) => {
    const b = db.get('SELECT * FROM books WHERE id = ?', ctx.params.id);
    if (!b) throw missing('e-book');
    const on = ctx.body.publish === true;
    if (on && (!b.book_file_id || !b.cover_file_id)) throw bad('Add the PDF file and a cover before you put it on sale.');
    if (on && !b.rights_declared_at && ctx.body.rightsDeclaration !== true) throw bad('Confirm that Agro Inspo owns this e-book or has the right to sell it.');
    db.run('UPDATE books SET status = ?, published_at = COALESCE(published_at, ?), rights_declared_at = COALESCE(rights_declared_at, ?), updated_at = ? WHERE id = ?', on ? 'published' : 'draft', on ? now() : null, on ? now() : null, now(), b.id);
    audit(ctx, on ? 'book.published' : 'book.unpublished', 'book', b.id);
    return { books: shop() };
  }, ADMIN);
  kit.bookBought = (userId, title) => mailUser(userId, `Your e-book: ${title}`, `Thank you for buying “${title}”.\n\nDownload it from your account:\n${cfg.appUrl}/account`);

  /* =========================================================
     ADMIN: overview, members, payment list
     ========================================================= */
  const ticketIncome = (eventId) => db.get("SELECT COALESCE(SUM(amount_ngn - refunded_ngn), 0) AS n, COALESCE(SUM(fee_ngn), 0) AS fees FROM payments WHERE purpose = 'event_ticket' AND subject_id = ? AND status IN ('successful','partially_refunded','refunded')", eventId);
  const count = (sql, ...p) => db.get(sql, ...p).n;

  route('GET', '/api/admin/institute', (ctx) => {
    const next = upcoming(ctx.user)[0] ?? null;
    return {
      next: next && { ...next, incomeNgn: ticketIncome(next.id).n },
      profit: db.all("SELECT * FROM events WHERE institute = 1 AND status != 'cancelled' AND starts_at < ? ORDER BY starts_at DESC LIMIT 6", now()).map((e) => {
        const i = ticketIncome(e.id);
        return { id: e.id, title: e.title, profitNgn: i.n - i.fees - e.facilitator_fee_ngn - e.other_costs_ngn };
      }),
      todo: {
        reports: count("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'"), appeals: count("SELECT COUNT(*) AS n FROM appeals WHERE status = 'open'"),
        requests: count("SELECT COUNT(*) AS n FROM support_tickets WHERE status != 'resolved'"), messages: count('SELECT COUNT(*) AS n FROM contact_messages WHERE done_at IS NULL'),
        drafts: count("SELECT COUNT(*) AS n FROM articles WHERE status = 'draft'"), noLink: next && !next.joinUrl ? next.id : null,
        experts: count("SELECT COUNT(*) AS n FROM expert_applications a JOIN users u ON u.id = a.user_id WHERE a.status = 'waiting' AND u.status = 'active'"),
        ideas: count("SELECT COUNT(*) AS n FROM class_ideas i JOIN users u ON u.id = i.user_id WHERE i.status = 'new' AND u.status = 'active'"),
        contact: !setting('site_phone') && !setting('site_email'), policies: !setting('site_policies')
      },
      testPayments: kit.payments.mode !== 'live'
    };
  }, ADMIN);

  const members = (q, max) => db.all(
    `SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.email_verified, u.created_at,
       (SELECT COUNT(*) FROM event_registrations r JOIN events e ON e.id = r.event_id WHERE r.user_id = u.id AND r.status = 'registered' AND e.institute = 1) AS webinars,
       (SELECT COUNT(*) FROM book_purchases b WHERE b.buyer_id = u.id AND b.status = 'paid') AS books,
       EXISTS (SELECT 1 FROM people p WHERE p.user_id = u.id AND p.kind = 'facilitator') AS facilitator
     FROM users u WHERE u.name LIKE :q OR u.email LIKE :q ORDER BY u.created_at DESC LIMIT ${max}`,
    { q: `%${String(q || '').slice(0, 80).replace(/[%_]/g, '')}%` }
  ).map((u) => ({
    id: u.id, name: u.name, email: u.email, phone: u.phone, status: u.status, emailVerified: !!u.email_verified, createdAt: u.created_at, webinars: u.webinars, books: u.books,
    type: u.role === 'admin' ? 'Admin' : u.facilitator ? 'Expert' : u.role === 'specialist' ? 'Expert, not approved' : 'Member'
  }));
  route('GET', '/api/admin/members', (ctx) => ({ members: members(ctx.query.get('q'), 200), total: count('SELECT COUNT(*) AS n FROM users') }), ADMIN);

  const sheet = (name, rows) => ({ file: { buffer: Buffer.from('\ufeff' + csv(rows)), mime: 'text/csv; charset=utf-8', filename: `${name}-${now().slice(0, 10)}.csv` } });
  route('GET', '/api/admin/members.csv', (ctx) => {
    audit(ctx, 'members.exported', 'user', '');
    return sheet('agro-inspo-members', [['Name', 'Email', 'Phone', 'Joined', 'Webinars', 'E-books', 'Type', 'Status'], ...members('', 100_000).map((m) => [m.name, m.email, m.phone, m.createdAt.slice(0, 10), m.webinars, m.books, m.type, m.status])]);
  }, ADMIN);
  route('GET', '/api/admin/payments.csv', (ctx) => {
    audit(ctx, 'payments.exported', 'payment', '');
    return sheet('agro-inspo-payments', [['Reference', 'Member', 'Email', 'For', 'Amount (NGN)', 'Refunded (NGN)', 'Status', 'Date'],
      ...db.all('SELECT p.*, u.name, u.email FROM payments p JOIN users u ON u.id = p.user_id ORDER BY p.created_at DESC').map((p) => [p.reference, p.name, p.email, p.description, p.amount_ngn, p.refunded_ngn, p.status, p.created_at.slice(0, 10)])]);
  }, ADMIN);
  route('GET', '/api/admin/money', () => {
    // Months are counted in Nigeria time (UTC+1, no daylight saving).
    const lagos = new Date(Date.now() + 60 * MIN);
    const month = new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), 1) - 60 * MIN).toISOString();
    return {
      soldThisMonthNgn: count("SELECT COALESCE(SUM(amount_ngn), 0) AS n FROM payments WHERE paid_at >= ? AND status IN ('successful','partially_refunded','refunded')", month),
      refundedNgn: count('SELECT COALESCE(SUM(refunded_ngn), 0) AS n FROM payments'),
      owedNgn: count("SELECT COALESCE(SUM(facilitator_fee_ngn), 0) AS n FROM events WHERE institute = 1 AND status != 'cancelled' AND facilitator_paid = 0 AND starts_at < ?", now())
    };
  }, ADMIN);
}

export const phoneOf = (v, bad) => {
  const s = String(v ?? '').trim();
  if (s && !/^\+?[\d\s()-]{7,24}$/.test(s)) throw bad('Enter a valid phone number.');
  return s;
};
