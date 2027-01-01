// Puts the articles in content/articles on the site the first time the server runs. Editing or deleting one in the admin is final.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId, now } from './security.js';

const content = join(dirname(fileURLToPath(import.meta.url)), '..', 'content');
const DONE = 'starter_articles';

export const starterArticles = () => readdirSync(join(content, 'articles')).filter((f) => f.endsWith('.md')).sort().map((f) => {
  const [head, ...rest] = readFileSync(join(content, 'articles', f), 'utf8').split('\n---\n');
  const meta = Object.fromEntries(head.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
  return { ...meta, slug: f.replace(/^\d+-|\.md$/g, ''), body: rest.join('\n---\n').trim() };
});

export function addStarterArticles(db, files) {
  if (db.get('SELECT 1 FROM platform_settings WHERE key = ?', DONE)) return 0;
  const list = starterArticles();
  let added = 0;
  db.tx(() => {
    for (const [i, a] of list.entries()) {
      if (db.get('SELECT 1 FROM articles WHERE slug = ?', a.slug)) continue;
      // A picture needs an owner; before there is an admin, the page falls back to the topic's own photo.
      const owner = db.get("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1")?.id;
      let image = null;
      if (owner) {
        const bytes = readFileSync(join(content, 'photos', `${a.photo}.jpg`));
        image = newId();
        files.put(image, bytes);
        db.run("INSERT INTO site_images (id, owner_id, mime, size_bytes, created_at) VALUES (?,?, 'image/jpeg', ?,?)", image, owner, bytes.length, now());
      }
      const at = new Date(Date.now() - i * 60_000).toISOString(); // keeps them in this order, newest first
      db.run("INSERT INTO articles (id, slug, title, topic, summary, body, image_id, status, created_by, published_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?, 'published', ?,?,?,?)",
        newId(), a.slug, a.title, a.topic, a.summary, a.body, image, owner ?? null, at, at, at);
      added++;
    }
    db.run('INSERT INTO platform_settings (key, value, updated_at) VALUES (?,?,?)', DONE, String(added), now());
  });
  return added;
}
