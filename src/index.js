// Agro Inspo server entry point.
//   Development:  npm run server   (API on :8787; run `npm run dev` alongside — Vite proxies /api)
//   Production:   npm run build && NODE_ENV=production npm start   (serves the API and the built site)
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import { createMailer } from './mailer.js';
import { createApp } from './app.js';
import { upsertAdmin } from './admin.js';
import { diskFiles } from './files.js';
import { addStarterArticles } from './starter.js';

const here = dirname(fileURLToPath(import.meta.url));
// The built site (frontend/dist). Set STATIC_DIR when it's deployed elsewhere, or empty to serve the API only.
const DIST = process.env.STATIC_DIR || join(here, '..', '..', 'frontend', 'dist');
const PORT = Number(process.env.PORT || 8787);

const uploadDir = process.env.UPLOAD_DIR || join(here, '..', 'data', 'uploads');
let db;
if (process.env.MONGODB_URI?.trim()) {
  const { openMongo } = await import('./mongo.js');
  try {
    db = await openMongo({ importFile: process.env.DATABASE_FILE || join(here, '..', 'data', 'agroinspo.db'), uploadDir });
  } catch (err) {
    // Stop instead of quietly using another database.
    console.error(err.message);
    process.exit(1);
  }
} else db = openDatabase();

// First admin from the environment (ADMIN_EMAIL / ADMIN_PASSWORD), for hosts without a shell such as
// Render's free plan. Only creates the account when it's missing, so a password changed in the app is kept.
if (process.env.ADMIN_EMAIL) {
  try {
    if (upsertAdmin(db, { email: process.env.ADMIN_EMAIL, name: process.env.ADMIN_NAME, password: process.env.ADMIN_PASSWORD, reset: false }) === 'created')
      console.log(`Created admin ${process.env.ADMIN_EMAIL.trim().toLowerCase()} from ADMIN_EMAIL.`);
    await db.flush?.();
  } catch (e) {
    console.error(`Admin not created: ${e.message}`);
  }
}
// The institute's first articles, added once. After that they belong to the admin.
addStarterArticles(db, db.files || diskFiles(uploadDir));
const api = createApp({ db, mailer: createMailer(db) });

// Reminders, listing expiry and other scheduled work.
setInterval(() => api.tick(), 60_000).unref();
api.tick();
if (db.flush) {
  // Work that finishes after a reply, such as email delivery results.
  setInterval(() => db.flush().catch((err) => !db.fenced && console.error('[mongo] Save failed:', err.name, err.code ?? '')), 2000).unref();
  for (const sig of ['SIGTERM', 'SIGINT'])
    process.once(sig, async () => {
      await db.close().catch((err) => console.error('[mongo] Last save failed:', err.name));
      process.exit(0);
    });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.json': 'application/json', '.woff2': 'font/woff2'
};

async function serveStatic(req, res) {
  let path = '/';
  try {
    path = normalize(decodeURIComponent(new URL(req.url, 'http://local').pathname)).replace(/^(\.\.[/\\])+/, '');
  } catch {
    // Malformed address (e.g. "/%zz"): serve the home page rather than crash.
  }
  let file = join(DIST, path);
  if (!file.startsWith(DIST)) file = join(DIST, 'index.html');
  try {
    if (!(await stat(file)).isFile()) throw new Error();
  } catch {
    file = join(DIST, 'index.html'); // SPA fallback
  }
  try {
    const body = await readFile(file);
    const isAsset = file.includes(`${join(DIST, 'assets')}`);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
      'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found. Run `npm run build` to create the site bundle.');
  }
}

createServer((req, res) => {
  // One bad request must never take the whole server down.
  Promise.resolve(req.url.startsWith('/api/') ? api(req, res) : serveStatic(req, res)).catch((err) => {
    console.error('[http]', err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end();
  });
}).listen(PORT, () => console.log(`Agro Inspo server on http://localhost:${PORT}`));
