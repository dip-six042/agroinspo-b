-- One optional photo per community post. A new table, so the existing files table is left alone.
CREATE TABLE post_photos (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id     TEXT REFERENCES posts(id) ON DELETE CASCADE,   -- empty until the post is published
  mime        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX post_photos_post ON post_photos(post_id);
