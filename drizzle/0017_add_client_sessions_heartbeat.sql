CREATE TABLE client_sessions (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  clean INTEGER NOT NULL DEFAULT 0,
  surface TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  heap_used_mb INTEGER,
  record TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
