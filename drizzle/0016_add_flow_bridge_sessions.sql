CREATE TABLE bridge_sessions (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  task_id TEXT,
  frame_token TEXT NOT NULL,
  page_url TEXT NOT NULL DEFAULT '',
  page_title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  frame_blob_key TEXT,
  frame_seq INTEGER NOT NULL DEFAULT 0,
  frame_at INTEGER,
  heartbeat_at INTEGER,
  last_result_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE bridge_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
