ALTER TABLE `stage_plan_jobs` ADD `stage` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `stage_plan_jobs` ADD `plan_state` text;
