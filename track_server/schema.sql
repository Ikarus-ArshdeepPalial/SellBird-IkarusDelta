-- One row per time a mail app loaded the picture. n is the order Sellbird reads them in.
CREATE TABLE IF NOT EXISTS opens (
  n  INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_opens_id ON opens(id);

-- One row per time a tracked link was followed. link is its number in that email.
CREATE TABLE IF NOT EXISTS clicks (
  n    INTEGER PRIMARY KEY AUTOINCREMENT,
  id   TEXT NOT NULL,
  link INTEGER NOT NULL,
  at   TEXT NOT NULL
);
