// Shows the institute site full of sample content, on this computer only.
//   npm run demo          then, in the frontend folder, npm run demo there too (http://localhost:5199)
//   npm run demo -- --fresh   starts again from the beginning
// It never reads .env, so it can't touch MongoDB, send email or take money.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = process.env.DEMO_DIR || join(here, '..', 'data', 'demo');
const file = join(dir, 'demo.db');
for (const k of ['MONGODB_URI', 'RESEND_API_KEY', 'KORA_MODE', 'KORA_SECRET_KEY', 'ADMIN_EMAIL', 'NODE_ENV']) delete process.env[k];
Object.assign(process.env, { DATABASE_FILE: file, UPLOAD_DIR: join(dir, 'uploads'), PORT: process.env.PORT || '8787', APP_URL: process.env.APP_URL || 'http://localhost:5199' });
process.env.ALLOWED_ORIGINS ||= `${process.env.APP_URL},http://localhost:${process.env.PORT}`;

if (process.argv.includes('--fresh')) rmSync(dir, { recursive: true, force: true });
if (!existsSync(file)) await fill();
await import('../src/index.js');
console.log(`Demo ready. Admin: admin@agroinspo.test   Member: amina@agroinspo.test   Password: ${PASSWORD()}`);

function PASSWORD() { return 'agroinspo-demo-2026'; }

async function fill() {
  const { openDatabase } = await import('../src/db.js');
  const { createMailer } = await import('../src/mailer.js');
  const { createApp } = await import('../src/app.js');
  const { hashPassword, newId } = await import('../src/security.js');
  const db = openDatabase(file);
  // Everything goes through the real API, so the samples obey the same rules as real content.
  const server = createServer(createApp({ db, mailer: createMailer(db, { log: false }), config: { ipRateLimits: false, exposeDevLinks: true } }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const client = () => {
    let cookie = '';
    return async (method, path, body, type) => {
      const res = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': type || 'application/json', 'X-Filename': 'sample' } : {}), Cookie: cookie }, body: body && (type ? body : JSON.stringify(body)) });
      for (const c of res.headers.getSetCookie()) cookie = c.split(';')[0];
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${method} ${path}: ${r.error?.message}`);
      return r;
    };
  };
  const iso = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  const DAY = 1440;
  db.run("INSERT INTO users (id,email,password_hash,name,role,email_verified,onboarded,created_at,updated_at) VALUES (?, 'admin@agroinspo.test', ?, 'Agro Inspo', 'admin', 1, 1, ?, ?)", newId(), hashPassword(PASSWORD()), iso(-60 * DAY), iso(-60 * DAY));
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@agroinspo.test', password: PASSWORD() });
  const members = {};
  for (const [i, name] of ['Amina Bello', 'Chidi Okafor', 'Bola Tijani', 'Musa Ibrahim', 'Efe Akpan', 'Ngozi Eze', 'Sample Facilitator'].entries()) {
    const c = client();
    const key = name.split(' ')[0].toLowerCase();
    const r = await c('POST', '/auth/signup', { name, email: `${key}@agroinspo.test`, password: PASSWORD(), role: 'farmer', acceptTerms: true });
    db.run('UPDATE users SET email_verified = 1, created_at = ? WHERE id = ?', iso(-(40 - i * 5) * DAY), r.user.id);
    members[key] = c;
  }
  const photo = async (name) => admin('POST', '/admin/images', readFileSync(join(here, '..', '..', 'frontend', 'src', 'photos', `${name}.jpg`)), 'image/jpeg').then((r) => r.imageId);

  const people = [];
  for (const [i, specialty] of ['Layers and egg production', 'Broilers and marketing', 'Poultry health'].entries())
    people.push((await admin('POST', '/admin/people', { kind: 'facilitator', name: 'Facilitator name', specialty, bio: 'Sample text. Their farm, how many birds they keep, their years of experience and what they teach go here.', location: 'State', accountEmail: i ? '' : 'sample@agroinspo.test', checked: true, visible: true, position: i })).person.id);
  for (const [i, specialty] of ['Founder', 'Webinars', 'Member support'].entries()) await admin('POST', '/admin/people', { kind: 'team', name: 'Team member', specialty, visible: true, position: i });

  // Saturdays at 10 am, Nigeria time (UTC+1).
  const saturday = (weeks) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + ((6 - d.getUTCDay() + 7) % 7 || 7) + weeks * 7); d.setUTCHours(9, 0, 0, 0); return d.toISOString(); };
  const pay = (reference) => client()('POST', `/payments/dummy-checkout/${reference}/complete`, { outcome: 'success' });
  const buy = async (who, id) => { const r = await members[who]('POST', `/webinars/${id}/ticket`, {}); if (r.reference) await pay(r.reference); };
  const webinar = async (d) => (await admin('POST', '/admin/webinars', { durationMin: 90, priceNgn: 5000, capacity: 50, joinUrl: 'https://meet.google.com/abc-defg-hij', recording: true, published: true, ...d, imageId: await photo(d.image) })).webinar.id;
  const outline = 'The full cost of 100 layers, line by line\nHow much space, light and air they need\nChoosing between cages and litter\nWhat to feed at each age\nWhen eggs start and how to sell them';
  const first = await webinar({ title: 'Start your first 100 layers', description: 'What to buy, what it costs and what to expect in the first 20 weeks.', outline, startsAt: saturday(2), facilitatorId: people[0], image: 'layers', facilitatorFeeNgn: 20000 });
  await webinar({ title: 'Brooding: keep more chicks alive', description: 'Heat, feed and clean water in the first 14 days.', outline: 'Get the room ready\nHeat, light and litter\nFeed and water in the first two weeks', startsAt: saturday(4), facilitatorId: people[2], image: 'chick' });
  await webinar({ title: 'Selling broilers at a profit', description: 'Work out your true cost per bird, then set your price.', outline: 'Your true cost per bird\nFinding buyers\nSetting a price', startsAt: saturday(6), facilitatorId: people[1], image: 'broilers', joinUrl: '' });
  for (const [title, image, weeks, fee, buyers] of [['Building a simple chicken house', 'ghana', 3, 8000, ['amina', 'chidi', 'bola', 'musa']], ['Finding buyers for your eggs', 'eggs', 6, 5000, ['amina', 'efe', 'ngozi']]]) {
    const id = await webinar({ title, image, description: 'A recorded class for new poultry farmers.', outline: '', startsAt: iso(DAY), facilitatorId: people[0], facilitatorFeeNgn: fee, facilitatorPaid: true });
    for (const b of buyers) await buy(b, id);
    db.run('UPDATE events SET starts_at = ? WHERE id = ?', new Date(new Date(saturday(0)).getTime() - weeks * 7 * DAY * 60_000).toISOString(), id);
    await admin('POST', `/admin/webinars/${id}/replay`, { replayUrl: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', priceNgn: 3000 });
  }
  for (const who of ['amina', 'chidi', 'efe']) await buy(who, first);

  const chicks = `Most early losses come from cold, thirst or crowding. You can prevent all three with a little work before the chicks arrive.

## Before they arrive
Clean the room, spread dry litter and turn the heat on early. The floor should already be warm when you open the boxes.

## Get the heat right
Start at about 32 to 34°C at chick height, then bring it down by about 3°C each week. Watch the birds as well as the thermometer.

| Huddled together | Too cold |
| Spread out, panting | Too hot |
| All on one side | A draught |
| Moving and eating | Just right |

## Check them every day
Give clean water before feed. Remove wet litter. Write down how many birds you have, how much they eat and any that die. If several look sick, call a vet the same day.`;
  const sample = 'This is sample text to show how the page looks. The real article, checked by the team, goes here.\n\n## A heading\nParagraphs, **bold words**, lists and pictures can all be added in the admin.\n\n- First point\n- Second point';
  for (const [title, topic, image, summary, body] of [
    ['Keeping hens outside', 'Housing', 'hens', 'Shade, a safe night house and a fence that keeps dogs out.'], ['Grading and selling eggs by the tray', 'Selling', 'eggs', 'Sort by size, keep them clean and agree the price first.'],
    ['Keep visitors from bringing disease in', 'Health', 'house', 'Simple rules for shoes, hands, tools and new birds.'], ['Broilers or layers: which should you start with?', 'Getting started', 'broilers', 'Broilers sell in weeks. Layers take months, then pay every day they lay.'],
    ['How to read what your birds leave in the feeder', 'Feed', 'feeders', 'What the leftovers say about the feed, the feeder and the birds.'], ['What 100 layers really cost to start', 'Money', 'trays', 'Birds, cages, feed and drugs, plus the costs people forget.'],
    ['The first 14 days with your chicks', 'Getting started', 'chick', 'How warm, how much water, and what to check morning and night.', chicks]
  ]) await admin('POST', '/admin/articles', { title, topic, summary, body: body || sample, imageId: await photo(image), status: 'published' });
  await admin('POST', '/admin/articles', { title: 'Choosing litter for a wet season', topic: 'Housing', summary: '', body: sample, status: 'draft' });

  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 420 595]/Contents 4 0 R/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold>>>>>>>>endobj\n4 0 obj<</Length 52>>stream\nBT /F1 24 Tf 60 480 Td (Sample e-book page) Tj ET \nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
  const books = [];
  for (const [title, cover, priceNgn, pages, description, chapters] of [
    ['Poultry record book', 'records', 1500, 40, 'Pages to print or fill in on your phone: birds, feed, eggs, drugs, sales and money.', 'Birds\nFeed\nEggs\nDrugs and vaccines\nSales and money'],
    ['Broilers in 8 weeks', 'broilers', 3000, 48, 'For anyone raising a first batch of broilers, from the day-old chicks to the day you sell.', 'Before you buy\nBrooding\nFeeding for weight\nHealth\nSelling the batch'],
    ['The first-time layer farmer', 'layers', 3500, 64, 'For anyone starting with about 100 laying hens, from the budget to the first trays sold.', 'Plan your budget\nChoose a site and house\nBuy healthy birds\nFeed at every age\nKeep disease out\nCollect, grade and sell eggs']
  ]) {
    const { book } = await admin('POST', '/books', { title, description, chapters, pages, priceNgn, topic: 'poultry' });
    await admin('POST', `/books/${book.id}/files/book`, pdf, 'application/pdf');
    await admin('POST', `/books/${book.id}/files/sample`, pdf, 'application/pdf');
    await admin('POST', `/books/${book.id}/files/cover`, readFileSync(join(here, 'institute-covers', `${cover}.jpg`)), 'image/jpeg');
    await admin('POST', `/admin/shop/${book.id}/publish`, { publish: true, rightsDeclaration: true });
    books.push(book.id);
  }
  for (const [who, b] of [['amina', 2], ['chidi', 2], ['efe', 0]]) await pay((await members[who]('POST', `/books/${books[b]}/buy`, {})).reference);

  const ask = async (who, minutesAgo, section, title, body, replies = []) => {
    const id = (await members[who]('POST', '/forum', { title, section, body })).question.id;
    db.run('UPDATE posts SET created_at = ? WHERE id = ?', iso(-minutesAgo), id);
    for (const [i, [by, text]] of replies.entries()) {
      const c = (await members[by]('POST', `/posts/${id}/comments`, { body: text })).comment;
      db.run('UPDATE comments SET created_at = ? WHERE id = ?', iso(-minutesAgo * (0.6 - i * 0.12)), c.id);
      if (!i) await members[who]('POST', `/comments/${c.id}/helpful`);
    }
    return id;
  };
  await ask('ngozi', 2 * DAY, 'Housing', 'How often should I change the litter?', '');
  const sneeze = await ask('efe', DAY + 300, 'Health', 'Birds sneezing at night. What should I check first?', 'They are 5 weeks old and in a closed room.', [['musa', 'Check the smell in the room. If your eyes sting, open it up and change wet litter. If it goes on, call a vet.']]);
  await ask('musa', DAY, 'Selling and profit', 'What do you charge hotels per crate?', 'I have about 20 crates a week.', [['bola', 'Agree one price for the month so you are not arguing every week.']]);
  await ask('bola', 400, 'Getting started', 'Where do you buy day-old chicks you trust in Ibadan?', '');
  await ask('chidi', 125, 'Feed', 'My layers stopped laying after I changed feed', 'I have 80 layers, 32 weeks old. I moved to a cheaper feed last week and eggs dropped from 70 a day to 45. Should I go back to the old feed at once?', [
    ['sample', 'Go back to the feed they were used to, then change slowly over 7 to 10 days, mixing in a little more of the new one each day. Check that it is made for layers and has enough calcium. Make sure water never ran out too.'],
    ['amina', 'Same thing happened to me. It took almost two weeks to come back up.'], ['musa', 'Check the date on the bag as well. Mine was old stock.']]);
  await ask('amina', 20, 'Housing', 'How many birds can I keep in a 10 by 12 ft room?', 'They are broilers.', [['chidi', 'I keep about 80 to 100 in that size until week 8.']]);
  await members.bola('POST', '/reports', { targetType: 'post', targetId: sneeze, reason: 'misinformation', details: 'Sample report.' });
  await client()('POST', '/contact', { name: 'Sample visitor', contact: '0800 000 0000', message: 'I would like to teach a class about feed. Who do I speak to?', website: '' });
  await new Promise((r) => server.close(r));
  db.close();
}
