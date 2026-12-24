CREATE TABLE providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  preset_id TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL,
  image_model TEXT NOT NULL DEFAULT '',
  video_model TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE gen_jobs ADD COLUMN provider_id INTEGER;
--> statement-breakpoint
ALTER TABLE gen_jobs ADD COLUMN provider_name TEXT;
--> statement-breakpoint
ALTER TABLE gen_jobs ADD COLUMN model TEXT;
--> statement-breakpoint
ALTER TABLE gen_jobs ADD COLUMN external_task_id TEXT;
