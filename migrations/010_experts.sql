-- Two kinds of account: people who learn, and experts who teach once the admin has approved them.

-- What an expert has sent us. Their public profile (a row in `people`) only changes when the admin approves it.
CREATE TABLE expert_applications (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  specialty  TEXT NOT NULL,
  bio        TEXT NOT NULL,
  location   TEXT NOT NULL,
  proof      TEXT NOT NULL,                       -- private: how we can check them
  photo_id   TEXT REFERENCES site_images(id),
  status     TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','approved','declined')),
  note       TEXT NOT NULL DEFAULT '',            -- the admin's answer
  sent_at    TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_expert_waiting ON expert_applications(status, sent_at);

-- Classes experts would like to teach.
CREATE TABLE class_ideas (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  details    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','declined')),
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX idx_ideas ON class_ideas(status, created_at);
