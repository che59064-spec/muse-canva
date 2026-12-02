CREATE TABLE `assets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`blob_key` text NOT NULL,
	`mime_type` text NOT NULL,
	`created_at` integer NOT NULL
);
