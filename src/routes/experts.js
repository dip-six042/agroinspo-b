// Experts: they send us their details, the admin approves them, then they can suggest classes and follow the ones they teach.
import { newId, now } from '../security.js';
import { sniff } from './books.js';
import { phoneOf } from './institute.js';

const HOUR = 60 * 60_000;
const ADMIN = { roles: ['admin'] };

export function registerExperts(kit) {
  const { db, route, audit, notify, mailer, HttpError, bad, str, requireVerified, cfg, limit } = kit;
  const imageUrl = (id) => (id ? `/api/images/${id}` : '');
  const profile = (userId) => db.get("SELECT * FROM people WHERE user_id = ? AND kind = 'facilitator' ORDER BY created_at LIMIT 1", userId);
  const applicationView = (a) => a && { specialty: a.specialty, bio: a.bio, location: a.location, proof: a.proof, photoId: a.photo_id, photoUrl: imageUrl(a.photo_id), status: a.status, note: a.note, sentAt: a.sent_at };
  const ideaView = (i) => ({ id: i.id, title: i.title, details: i.details, status: i.status, note: i.note, createdAt: i.created_at });
  const tellTeam = (subject, text) => {
    const to = db.get("SELECT value FROM platform_settings WHERE key = 'site_email'")?.value;
    if (to) void mailer.send({ to, subject, text: `${text}\n\n${cfg.appUrl}/admin/people` });
  };
  const often = (ctx, what, max, ms) => { if (!limit(`${what}:${ctx.user.id}`, max, ms)) throw new HttpError(429, 'rate_limited', 'You have sent a lot in a short time. Please try again later.'); };

  /* ----- the expert's own page ----- */
  const mine = (user) => {
    const p = profile(user.id);
    return {
      application: applicationView(db.get('SELECT * FROM expert_applications WHERE user_id = ?', user.id)) ?? null,
      profile: p ? { id: p.id, name: p.name, specialty: p.specialty, bio: p.bio, location: p.location, photoId: p.photo_id, photoUrl: imageUrl(p.photo_id), visible: !!p.visible } : null,
      ideas: db.all('SELECT * FROM class_ideas WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', user.id).map(ideaView),
      // How many seats are taken, never who took them.
      classes: p ? db.all(
        `SELECT e.*, (SELECT COUNT(*) FROM event_registrations r WHERE r.event_id = e.id AND r.status = 'registered') AS taken
         FROM events e WHERE e.institute = 1 AND e.published = 1 AND e.facilitator_id = ? ORDER BY e.starts_at DESC LIMIT 100`, p.id
      ).map((e) => {
        const state = kit.webinarState(e);
        return { id: e.id, title: e.title, startsAt: e.starts_at, state, seatsTaken: e.taken, capacity: e.capacity, feeNgn: e.facilitator_fee_ngn, feePaid: !!e.facilitator_paid, joinUrl: ['upcoming', 'live'].includes(state) ? e.join_url : '' };
      }) : []
    };
  };
  route('GET', '/api/me/expert', (ctx) => mine(ctx.user), { auth: true });

  route('POST', '/api/me/expert/photo', (ctx) => {
    requireVerified(ctx);
    often(ctx, 'expert-photo', 20, HOUR);
    if (!sniff(ctx.rawBody, ctx.contentType)) throw bad('That file isn’t a picture we can read. Use a JPG, PNG or WebP picture.');
    const id = newId();
    cfg.files.put(id, ctx.rawBody);
    db.run('INSERT INTO site_images (id, owner_id, mime, size_bytes, created_at) VALUES (?,?,?,?,?)', id, ctx.user.id, ctx.contentType, ctx.rawBody.length, now());
    return { status: 201, body: { imageId: id, imageUrl: imageUrl(id) } };
  }, { auth: true, raw: { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5 * 1024 * 1024 } });

  route('PUT', '/api/me/expert', (ctx) => {
    requireVerified(ctx);
    often(ctx, 'expert', 10, HOUR);
    const b = ctx.body;
    const d = {
      specialty: str(b.specialty, 'What you can teach', { min: 3, max: 120 }), bio: str(b.bio, 'About you', { min: 40, max: 1500 }), location: str(b.location, 'State', { min: 2, max: 80 }),
      proof: str(b.proof, 'How we can check', { min: 10, max: 1500 }), phone: phoneOf(b.phone, bad)
    };
    if (!d.phone) throw bad('Add your phone number so we can call you.');
    const photo = b.photoId ? String(b.photoId) : null;
    // Their own upload, or the photo the admin already put on their profile.
    if (photo && photo !== profile(ctx.user.id)?.photo_id && !db.get('SELECT 1 FROM site_images WHERE id = ? AND owner_id = ?', photo, ctx.user.id)) throw bad('That picture is no longer available. Add it again.');
    db.tx(() => {
      db.run(
        `INSERT INTO expert_applications (user_id, specialty, bio, location, proof, photo_id, status, sent_at) VALUES (?,?,?,?,?,?,'waiting',?)
         ON CONFLICT(user_id) DO UPDATE SET specialty = excluded.specialty, bio = excluded.bio, location = excluded.location, proof = excluded.proof, photo_id = excluded.photo_id,
           status = 'waiting', note = '', sent_at = excluded.sent_at, decided_at = NULL, decided_by = NULL`,
        ctx.user.id, d.specialty, d.bio, d.location, d.proof, photo, now());
      db.run("UPDATE users SET phone = ?, role = CASE WHEN role IN ('farmer','enthusiast') THEN 'specialist' ELSE role END, updated_at = ? WHERE id = ?", d.phone, now(), ctx.user.id);
      audit(ctx, 'expert.applied', 'user', ctx.user.id);
    });
    tellTeam('An expert is waiting for your answer', `${ctx.user.name.replace(/[\r\n]+/g, ' ')} wants to teach: ${d.specialty}`);
    return mine(ctx.user);
  }, { auth: true });

  route('POST', '/api/me/expert/ideas', (ctx) => {
    requireVerified(ctx);
    if (!profile(ctx.user.id)) throw new HttpError(403, 'not_approved', 'You can suggest a class once we have approved you.');
    often(ctx, 'idea', 10, 24 * HOUR);
    const title = str(ctx.body.title, 'Class title', { min: 5, max: 140 });
    const details = str(ctx.body.details, 'What people will learn', { min: 20, max: 3000 });
    db.run('INSERT INTO class_ideas (id, user_id, title, details, created_at) VALUES (?,?,?,?,?)', newId(), ctx.user.id, title, details, now());
    tellTeam('An expert suggested a class', `${ctx.user.name.replace(/[\r\n]+/g, ' ')} would like to teach “${title}”.`);
    return { status: 201, body: mine(ctx.user) };
  }, { auth: true });

  /* ----- admin ----- */
  route('GET', '/api/admin/experts', () => ({
    applications: db.all("SELECT a.*, u.name, u.email, u.phone FROM expert_applications a JOIN users u ON u.id = a.user_id WHERE a.status = 'waiting' AND u.status = 'active' ORDER BY a.sent_at")
      .map((a) => ({ ...applicationView(a), userId: a.user_id, name: a.name, email: a.email, phone: a.phone, already: !!profile(a.user_id) })),
    ideas: db.all("SELECT i.*, u.name FROM class_ideas i JOIN users u ON u.id = i.user_id WHERE i.status = 'new' AND u.status = 'active' ORDER BY i.created_at")
      .map((i) => ({ ...ideaView(i), name: i.name, personId: profile(i.user_id)?.id ?? '' }))
  }), ADMIN);

  route('POST', '/api/admin/experts/:userId/decide', (ctx) => {
    const a = db.get("SELECT a.*, u.name, u.status AS account FROM expert_applications a JOIN users u ON u.id = a.user_id WHERE a.user_id = ? AND a.status = 'waiting'", ctx.params.userId);
    if (!a) throw new HttpError(404, 'not_found', 'This has already been answered.');
    if (ctx.body.sentAt !== a.sent_at) throw new HttpError(409, 'changed', 'They have just changed what they sent. Refresh the page and read it again.');
    const yes = ctx.body.approve === true;
    if (yes && a.account !== 'active') throw bad('This account is suspended.');
    const note = str(ctx.body.note, 'Your message', { min: yes ? 0 : 5, max: 1000 });
    db.tx(() => {
      db.run('UPDATE expert_applications SET status = ?, note = ?, decided_at = ?, decided_by = ? WHERE user_id = ?', yes ? 'approved' : 'declined', note, now(), ctx.user.id, a.user_id);
      if (yes) {
        const p = profile(a.user_id);
        if (p) db.run('UPDATE people SET specialty = ?, bio = ?, location = ?, photo_id = ?, checked = 1, updated_at = ? WHERE id = ?', a.specialty, a.bio, a.location, a.photo_id, now(), p.id);
        else db.run(
          "INSERT INTO people (id, kind, name, specialty, bio, location, photo_id, user_id, checked, visible, position, created_at, updated_at) VALUES (?, 'facilitator', ?,?,?,?,?,?, 1, 1, (SELECT COALESCE(MAX(position), 0) + 1 FROM people), ?, ?)",
          newId(), a.name, a.specialty, a.bio, a.location, a.photo_id, a.user_id, now(), now());
      }
      audit(ctx, yes ? 'expert.approved' : 'expert.declined', 'user', a.user_id);
    });
    notify(a.user_id, 'expert', yes ? 'You are approved' : 'We can’t approve your profile yet', yes ? 'Your expert profile is on the site.' : note, 'expert:me');
    kit.mailUser(a.user_id, yes ? 'You are now an Agro Inspo expert' : 'About your expert profile',
      `${yes ? 'We have approved your profile and it is now on the site. You can suggest a class from your account.' : 'We can’t approve your expert profile yet.'}${note ? `\n\n${note}` : ''}\n\n${yes ? 'Open your expert page' : 'You can change it and send it again'}:\n${cfg.appUrl}/account/expert`);
    return { ok: true };
  }, ADMIN);

  route('POST', '/api/admin/ideas/:id/decide', (ctx) => {
    const i = db.get("SELECT * FROM class_ideas WHERE id = ? AND status = 'new'", ctx.params.id);
    if (!i) throw new HttpError(404, 'not_found', 'This has already been answered.');
    const yes = ctx.body.accept === true;
    const note = str(ctx.body.note, 'Your message', { min: yes ? 0 : 5, max: 1000 });
    db.run('UPDATE class_ideas SET status = ?, note = ?, decided_at = ? WHERE id = ?', yes ? 'accepted' : 'declined', note, now(), i.id);
    audit(ctx, yes ? 'idea.accepted' : 'idea.declined', 'idea', i.id);
    notify(i.user_id, 'expert', yes ? 'We like your class idea' : 'About your class idea', note || i.title, 'expert:me');
    kit.mailUser(i.user_id, `Your class idea: ${i.title}`, `${yes ? `We would like you to teach “${i.title}”. We will contact you to agree the date and your fee.` : `We won’t run “${i.title}” for now.`}${note ? `\n\n${note}` : ''}`);
    return { ok: true };
  }, ADMIN);
}
