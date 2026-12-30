-- Snurfusa schema. Applied by `wrangler d1 migrations apply snurfusa`.
-- Times are UTC ISO-8601 strings; durations are whole seconds.
CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

-- At most one running stopwatch per person.
CREATE TABLE sessions (
  person_id INTEGER PRIMARY KEY REFERENCES people(id),
  started_at TEXT NOT NULL
);

CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL REFERENCES people(id),
  kind TEXT NOT NULL CHECK (kind IN ('timer', 'bonus', 'manual')),
  chore TEXT,
  note TEXT NOT NULL DEFAULT '',
  start TEXT NOT NULL,
  seconds INTEGER NOT NULL CHECK (seconds >= 0),
  created_at TEXT NOT NULL
);

CREATE INDEX entries_start ON entries(start);

INSERT INTO people (id, name) VALUES (1, 'Jón'), (2, 'Maki');
