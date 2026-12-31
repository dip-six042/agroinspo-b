// MongoDB storage. Used when MONGODB_URI is set; without it the server keeps using the SQLite file.
//
// MongoDB holds all the data: one collection per table, one document per row, uploads in GridFS ("uploads").
// The server works on a copy in memory, built from MongoDB when it starts, so every query, rule and
// transaction in the app behaves exactly as it does on SQLite. Each request's changes are written to MongoDB
// in one transaction BEFORE the reply is sent (app.js awaits db.flush()), so "saved" always means saved in MongoDB.
//
// Only one server may write at a time. A starting server takes ownership (the _agro/owner document); an older
// one then can't save, answers 503 and is replaced by the host. This makes overlapping deploys safe.
// Editing documents by hand in Atlas takes effect only after a server restart, and may be overwritten.
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { MongoClient, GridFSBucket, ReadPreference } from 'mongodb';
import { openDatabase, latestVersion } from './db.js';
import { diskFiles } from './files.js';

const META = '_agro';
const SAVE_TIMEOUT_MS = 12_000;
const CHUNK = 500;
const quote = (s) => `"${s.replace(/"/g, '""')}"`;
const majority = { readConcern: { level: 'majority' }, writeConcern: { w: 'majority' }, readPreference: ReadPreference.primary };

function describeTables(raw) {
  return raw.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => {
    const info = raw.prepare(`PRAGMA table_info(${quote(name)})`).all();
    const pk = info.filter((c) => c.pk).sort((a, b) => a.pk - b.pk);
    return { name, columns: info.map((c) => c.name), pk: pk.map((c) => c.name), rowidIsKey: pk.length === 1 && /^integer$/i.test(pk[0].type) };
  });
}

/** Turns an in-memory database into one whose changes are saved to MongoDB. `mongo` = { client, dbName, token }. */
export function attachMongo(db, { client, dbName, token }) {
  const raw = db.raw;
  const store = client.db(dbName, majority);
  const bucket = new GridFSBucket(store, { bucketName: 'uploads' });
  let tables = [];

  /* ----- which rows changed (temp triggers; they also see cascading deletes) ----- */
  // No unique key here: SQLite applies the outer statement's ON CONFLICT rule inside triggers, so a clash would fail it.
  raw.exec('CREATE TEMP TABLE _dirty (tbl TEXT NOT NULL, k TEXT NOT NULL)');
  function track() {
    for (const t of tables) for (const op of ['ins', 'upd', 'del']) raw.exec(`DROP TRIGGER IF EXISTS temp.${quote(`_m_${op}_${t.name}`)}`);
    tables = describeTables(raw);
    for (const t of tables) {
      const key = (row) => `json_array(${(t.pk.length ? t.pk : ['rowid']).map((c) => `${row}.${quote(c)}`).join(', ')})`;
      const mark = (row) => `INSERT INTO _dirty (tbl, k) VALUES ('${t.name}', ${key(row)});`;
      for (const [op, on, body] of [['ins', 'INSERT', mark('NEW')], ['upd', 'UPDATE', mark('OLD') + mark('NEW')], ['del', 'DELETE', mark('OLD')]])
        raw.exec(`CREATE TEMP TRIGGER ${quote(`_m_${op}_${t.name}`)} AFTER ${on} ON main.${quote(t.name)} BEGIN ${body} END`);
    }
  }
  const idOf = (k) => {
    const v = JSON.parse(k);
    return v.length === 1 ? v[0] : k;
  };
  const readRow = (t, k) => {
    const cols = t.pk.length ? t.pk : ['rowid'];
    return raw.prepare(`SELECT rowid AS _n, * FROM ${quote(t.name)} WHERE ${cols.map((c) => `${quote(c)} = ?`).join(' AND ')}`).get(...JSON.parse(k));
  };
  function markAll() {
    for (const t of tables)
      raw.exec(`INSERT INTO _dirty (tbl, k) SELECT '${t.name}', json_array(${(t.pk.length ? t.pk : ['rowid']).map(quote).join(', ')}) FROM ${quote(t.name)}`);
  }

  /* ----- files ----- */
  const unsaved = new Map();
  const cache = new Map(); // small images are shown again and again
  let cached = 0;
  function remember(id, buf) {
    if (buf.length > 2e6 || cache.has(id)) return;
    cache.set(id, buf);
    cached += buf.length;
    for (const [k, v] of cache) {
      if (cached <= 32e6) break;
      cache.delete(k);
      cached -= v.length;
    }
  }
  async function uploadFile(id, buf) {
    await bucket.delete(id).catch(() => {}); // left over from an attempt that didn't finish
    await new Promise((done, fail) => bucket.openUploadStreamWithId(id, String(id)).on('finish', done).on('error', fail).end(buf));
  }
  db.files = {
    put: (id, buf) => void unsaved.set(id, buf),
    async get(id) {
      const here = unsaved.get(id) || cache.get(id);
      if (here) return here;
      const chunks = [];
      try {
        for await (const c of bucket.openDownloadStream(id)) chunks.push(c);
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      const buf = Buffer.concat(chunks);
      remember(id, buf);
      return buf;
    }
  };

  /* ----- saving ----- */
  db.fenced = false;
  const fence = () => {
    if (!db.fenced) console.error('[mongo] Another server now owns this database. This one stops saving; restart it to take over again.');
    db.fenced = true;
    const err = new Error('Another server owns the database');
    err.fenced = true;
    return err;
  };
  const claim = async (session) => {
    const r = await store.collection(META).updateOne({ _id: 'owner', token }, { $inc: { saves: 1 } }, session ? { session } : { timeoutMS: SAVE_TIMEOUT_MS });
    if (!r.matchedCount) throw fence();
  };
  const dirtyRows = () => raw.prepare('SELECT DISTINCT tbl, k FROM _dirty').all();
  const putBack = (rows) => {
    const ins = raw.prepare('INSERT INTO _dirty (tbl, k) VALUES (?, ?)');
    for (const r of rows) ins.run(r.tbl, r.k);
  };

  async function save({ chunk } = {}) {
    if (db.fenced) throw fence();
    // Everything up to the first await runs in one go, so this is a consistent snapshot.
    const rows = dirtyRows();
    const files = [...unsaved];
    if (!rows.length && !files.length) return;
    raw.exec('DELETE FROM _dirty');
    const byName = new Map(tables.map((t) => [t.name, t]));
    const ops = rows.map(({ tbl, k }) => {
      const row = readRow(byName.get(tbl), k);
      const _id = idOf(k);
      return [tbl, row ? { replaceOne: { filter: { _id }, replacement: { _id, ...row }, upsert: true } } : { deleteOne: { filter: { _id } } }];
    });
    try {
      for (const [id, buf] of files) await uploadFile(id, buf);
      const size = chunk || ops.length || 1;
      for (let i = 0; i < ops.length; i += size) {
        const groups = Map.groupBy(ops.slice(i, i + size), ([tbl]) => tbl);
        await client.withSession((session) =>
          session.withTransaction(async () => {
            await claim(session);
            for (const [tbl, list] of groups) await store.collection(tbl).bulkWrite(list.map(([, op]) => op), { session, ordered: false });
          }, { ...majority, timeoutMS: chunk ? 60_000 : SAVE_TIMEOUT_MS })
        );
      }
      for (const [id, buf] of files) {
        if (unsaved.get(id) === buf) unsaved.delete(id);
        remember(id, buf);
      }
    } catch (err) {
      putBack(rows); // still in memory; the next save tries again (rows are written whole, so repeating is safe)
      throw err;
    }
  }

  let running = null;
  let queued = null;
  /** Resolves once every change made so far is safely in MongoDB. Requests arriving together share one save. */
  db.flush = () => {
    if (queued) return queued;
    if (!running && !unsaved.size && !dirtyRows().length) return Promise.resolve();
    const start = () => {
      queued = null;
      running = save().finally(() => (running = null));
      return running;
    };
    if (!running) return start();
    queued = running.catch(() => {}).then(start);
    return queued;
  };
  /** Before money moves: save, and make sure this server is still the owner. */
  db.confirmOwner = async () => {
    await db.flush();
    await claim();
  };

  /* ----- start-up ----- */
  function insertRows(t, docs) {
    if (!docs.length) return;
    const cols = t.columns;
    const names = [...(t.rowidIsKey ? [] : ['rowid']), ...cols];
    const ins = raw.prepare(`INSERT INTO ${quote(t.name)} (${names.map(quote).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
    docs.sort((a, b) => a._n - b._n);
    for (const d of docs) ins.run(...(t.rowidIsKey ? [] : [d._n]), ...cols.map((c) => d[c] ?? null));
  }
  function fill(readTable) {
    raw.exec('PRAGMA foreign_keys = OFF; BEGIN');
    try {
      for (const t of tables) {
        raw.exec(`DELETE FROM ${quote(t.name)}`); // rows the migrations add themselves
        insertRows(t, readTable(t));
      }
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    } finally {
      raw.exec('PRAGMA foreign_keys = ON');
    }
    const broken = raw.prepare('PRAGMA foreign_key_check').all();
    if (broken.length) throw new Error(`The data has ${broken.length} broken links (first: ${broken[0].table} → ${broken[0].parent}). Nothing was changed.`);
  }

  db.start = {
    async load(version) {
      tables = describeTables(raw);
      const docs = new Map();
      await Promise.all(tables.map(async (t) => docs.set(t.name, await store.collection(t.name).find().toArray())));
      fill((t) => docs.get(t.name));
      if (version < latestVersion()) {
        db.migrate();
        track();
        markAll();
        const keep = Map.groupBy(dirtyRows(), (r) => r.tbl);
        await save({ chunk: CHUNK });
        // Rows a migration removed.
        for (const t of tables) await store.collection(t.name).deleteMany({ _id: { $nin: (keep.get(t.name) || []).map((r) => idOf(r.k)) } });
      } else track();
    },
    /** First start: copies the existing SQLite file and uploads, or begins empty. */
    async importFrom(file, uploadDir) {
      track();
      let count = 0;
      if (file && existsSync(file)) {
        const old = openDatabase(file);
        const disk = diskFiles(uploadDir);
        try {
          fill((t) => old.raw.prepare(`SELECT rowid AS _n, * FROM ${quote(t.name)}`).all());
          count = old.get('SELECT COUNT(*) AS n FROM users').n;
          raw.exec('DELETE FROM _dirty');
          markAll();
          const missing = [];
          for (const { id } of old.all('SELECT storage_key AS id FROM files UNION SELECT id FROM post_photos UNION SELECT id FROM site_images')) {
            const buf = disk.get(id); // one at a time, so large books don't fill the memory
            if (buf) await uploadFile(id, buf);
            else missing.push(id);
          }
          if (missing.length) console.warn(`[mongo] ${missing.length} uploaded file(s) were already missing from ${uploadDir}.`);
        } finally {
          old.close();
        }
      } else markAll();
      await save({ chunk: CHUNK });
      return count;
    }
  };

  const closeRaw = db.close;
  db.close = async () => {
    try {
      if (!db.fenced) await db.flush();
    } finally {
      await client.close();
      closeRaw();
    }
  };
  return db;
}

/** Opens the MongoDB database, copying the current SQLite data into it the first time. */
export async function openMongo({ uri = process.env.MONGODB_URI, dbName, importFile, uploadDir } = {}) {
  // Separate names, so a laptop never takes the live site's data.
  dbName = dbName || process.env.MONGODB_DB || (process.env.NODE_ENV === 'production' ? 'agroinspo' : 'agroinspo_dev');
  let client;
  try {
    client = new MongoClient(uri.trim(), { appName: 'agroinspo', serverSelectionTimeoutMS: 15_000, maxPoolSize: 10, ignoreUndefined: false });
    await client.connect();
    await client.db(dbName).command({ ping: 1 });
  } catch (err) {
    await client?.close().catch(() => {});
    // Never print the link: it contains the password.
    const why = err.code === 8000 || err.code === 18 || /auth/i.test(err.message) ? 'the username or password in MONGODB_URI is wrong'
      : err.name === 'MongoParseError' || err.name === 'MongoAPIError' || err instanceof TypeError ? 'MONGODB_URI is not a valid MongoDB link'
        : 'the server could not be reached. In Atlas, open Network Access and allow this server’s address';
    throw new Error(`MongoDB: ${why} (${err.name}).`);
  }
  try {
    const meta = client.db(dbName, majority).collection(META);
    const token = randomUUID();
    await meta.updateOne({ _id: 'owner' }, { $set: { token, since: new Date() } }, { upsert: true });
    const state = await meta.findOne({ _id: 'state' });
    if (state?.ready) {
      const top = await client.db(dbName, majority).collection('schema_migrations').find().sort({ _id: -1 }).limit(1).next();
      if (!top) throw new Error('MongoDB: the data looks incomplete (schema_migrations is empty).');
      if (top._id > latestVersion()) throw new Error('MongoDB: the data was saved by a newer version of the server. Deploy the latest code.');
      const db = attachMongo(openDatabase(':memory:', { upTo: top._id }), { client, dbName, token });
      await db.start.load(top._id);
      console.log(`[mongo] Loaded database "${dbName}".`);
      return db;
    }
    const db = attachMongo(openDatabase(':memory:'), { client, dbName, token });
    const n = await db.start.importFrom(importFile, uploadDir);
    await meta.updateOne({ _id: 'state' }, { $set: { ready: true, since: new Date(), imported: n } }, { upsert: true });
    console.log(`[mongo] Set up database "${dbName}"${n ? ` with ${n} existing account(s) copied in` : ', empty'}.`);
    return db;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}
