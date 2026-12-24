CREATE TABLE ai_plan_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  provider_id INTEGER,
  engine TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  task_id TEXT,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
