CREATE TABLE gen_jobs (
  id TEXT PRIMARY KEY,
  board_id INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  prompt TEXT NOT NULL,
  aspect TEXT NOT NULL,
  duration_sec INTEGER,
  status TEXT NOT NULL,
  task_id TEXT,
  result_blob_key TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
