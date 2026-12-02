ALTER TABLE `assets` ADD COLUMN `collection` text DEFAULT 'mine' NOT NULL;
--> statement-breakpoint
UPDATE `assets` SET `collection` = 'pose' WHERE `blob_key` LIKE 'library/pose-%';
