-- One row per email handed over. raw is the finished message; it's emptied as soon as the
-- email is sent, cancelled or given back. Times are seconds since 1970.
CREATE TABLE IF NOT EXISTS jobs (
  ref        TEXT PRIMARY KEY,
  inbox      TEXT NOT NULL,
  send_at    INTEGER NOT NULL,
  until      INTEGER NOT NULL,
  raw        TEXT NOT NULL DEFAULT '',
  state      TEXT NOT NULL,            -- queued, sending, sent, failed, unsure, back, cancelled
  error      TEXT NOT NULL DEFAULT '',
  gmail_id   TEXT NOT NULL DEFAULT '',
  thread_id  TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER NOT NULL DEFAULT 0,
  sent_at    INTEGER NOT NULL DEFAULT 0,
  done_at    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(state, send_at);

-- The inboxes it may send from. token is Google's send-only permission
-- and the app it was given to, encrypted with SEND_SECRET.
CREATE TABLE IF NOT EXISTS inboxes (
  address      TEXT PRIMARY KEY,
  token        TEXT NOT NULL,
  problem      TEXT NOT NULL DEFAULT '',
  next_at      INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
