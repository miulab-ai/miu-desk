CREATE TABLE IF NOT EXISTS desks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  hardware_hash TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
