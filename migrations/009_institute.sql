-- Agro Inspo becomes a poultry institute: webinars, articles, e-books and a question forum.

ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT '';

-- Pictures shown on public pages (webinars, articles, people).
CREATE TABLE site_images (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime       TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

-- Facilitators and team members shown on the site.
CREATE TABLE people (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('facilitator','team')),
  name       TEXT NOT NULL,
  specialty  TEXT NOT NULL DEFAULT '',
  bio        TEXT NOT NULL DEFAULT '',
  location   TEXT NOT NULL DEFAULT '',
  photo_id   TEXT REFERENCES site_images(id),
  user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,   -- their member account; shows a label on forum replies
  checked    INTEGER NOT NULL DEFAULT 0,
  visible    INTEGER NOT NULL DEFAULT 1,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Webinars are events run by the institute (institute = 1).
ALTER TABLE events ADD COLUMN institute INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN published INTEGER NOT NULL DEFAULT 1;
ALTER TABLE events ADD COLUMN join_url TEXT NOT NULL DEFAULT '';            -- private: ticket holders only
ALTER TABLE events ADD COLUMN outline TEXT NOT NULL DEFAULT '';             -- one lesson point per line
ALTER TABLE events ADD COLUMN image_id TEXT REFERENCES site_images(id);
ALTER TABLE events ADD COLUMN facilitator_id TEXT REFERENCES people(id);
ALTER TABLE events ADD COLUMN replay_price_ngn INTEGER;                     -- empty: ticket holders only
ALTER TABLE events ADD COLUMN facilitator_fee_ngn INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN facilitator_paid INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN other_costs_ngn INTEGER NOT NULL DEFAULT 0;

ALTER TABLE books ADD COLUMN chapters TEXT NOT NULL DEFAULT '';             -- one chapter per line

CREATE TABLE articles (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  topic        TEXT NOT NULL,
  summary      TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  byline       TEXT NOT NULL DEFAULT 'Agro Inspo team',
  image_id     TEXT REFERENCES site_images(id),
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  published_at TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX idx_articles_published ON articles(status, published_at);

-- Forum questions are posts with kind 'question', a title and a section.
ALTER TABLE posts ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN section TEXT NOT NULL DEFAULT '';

CREATE TABLE comment_likes (
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);

CREATE TABLE contact_messages (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  contact    TEXT NOT NULL,
  message    TEXT NOT NULL,
  done_at    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_contact_open ON contact_messages(done_at, created_at);
