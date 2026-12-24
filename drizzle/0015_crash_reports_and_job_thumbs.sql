ALTER TABLE gen_jobs ADD COLUMN thumb_blob_key TEXT;
--> statement-breakpoint
CREATE TABLE crash_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  surface TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  record TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
