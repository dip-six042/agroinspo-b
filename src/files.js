// Uploaded files (CVs, books, photos, adverts). On disk by default; in MongoDB when MONGODB_URI is set (src/mongo.js).
// put() is synchronous and get() may return a promise; get() gives null when the file doesn't exist.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';

export function diskFiles(dir) {
  const at = (id) => join(dir, basename(String(id)));
  return {
    put(id, buffer) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(at(id), buffer);
    },
    get: (id) => (existsSync(at(id)) ? readFileSync(at(id)) : null)
  };
}
