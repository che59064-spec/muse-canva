CREATE TABLE `stage_plan_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`description` text NOT NULL,
	`duration` integer NOT NULL,
	`aspect` text NOT NULL,
	`provider_id` integer,
	`engine` text NOT NULL DEFAULT '',
	`status` text NOT NULL,
	`task_id` text,
	`scene` text,
	`summary` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
