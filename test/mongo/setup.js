// Runs the ordinary test files with MongoDB switched on: every openDatabase(':memory:') is saved to MongoDB,
// and after each file the two must hold exactly the same data.
import { registerHooks } from 'node:module';
import { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

if (process.env.NODE_TEST_CONTEXT) {
  const { MongoClient } = await import('mongodb');
  const { testMongo } = await import('./server.js');
  const mongo = await testMongo();
  const client = await new MongoClient(mongo.uri).connect();
  const ready = [];
  for (let i = 0; i < 12; i++) {
    const dbName = `t_${randomUUID().slice(0, 12)}`;
    await client.db(dbName).collection('_agro').insertOne({ _id: 'owner', token: 'test' });
    ready.push(dbName);
  }
  const opened = [];
  const { attachMongo } = await import('../../src/mongo.js');
  const real = await import('../../src/db.js');
  globalThis.__openMongoTestDb = (file, opts) => {
    const dbName = ready.pop();
    const db = attachMongo(real.openDatabase(file, opts), { client, dbName, token: 'test' });
    db.close = () => {};
    db.start.importFrom().catch((e) => { throw e; });
    opened.push({ db, dbName });
    return db;
  };
  registerHooks({
    load(url, ctx, next) {
      if (url.includes('mongo-test-db')) return { format: 'module', shortCircuit: true, source: 'export const openDatabase = (f, o) => globalThis.__openMongoTestDb(f, o);' };
      return next(url, ctx);
    },
    resolve(spec, ctx, next) {
      if (spec.endsWith('src/db.js') && /\/test\/[^/]+\.test\.js$/.test(ctx.parentURL || '')) return { url: 'file:///mongo-test-db.js', shortCircuit: true };
      return next(spec, ctx);
    }
  });
  after(async () => {
    let rows = 0;
    for (const { db, dbName } of opened) {
      await db.flush();
      for (const { name } of db.all("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
        const mine = db.all(`SELECT rowid AS _n, * FROM "${name}" ORDER BY rowid`).map((r) => ({ ...r }));
        const theirs = (await client.db(dbName).collection(name).find().sort({ _n: 1 }).toArray()).map(({ _id, ...r }) => r);
        assert.deepEqual(theirs, mine, `${name} differs between MongoDB and memory`);
        rows += mine.length;
      }
      await client.db(dbName).dropDatabase();
    }
    console.log(`MongoDB matches memory: ${opened.length} database(s), ${rows} rows`);
    await client.close();
    await mongo.stop();
  });
}
