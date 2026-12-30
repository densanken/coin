DROP TABLE `activity_progress`;--> statement-breakpoint
DROP TABLE `discord_accounts`;--> statement-breakpoint
CREATE TABLE `activity_progress` (
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`day` integer NOT NULL,
	`units` integer NOT NULL,
	`points` integer NOT NULL,
	`last_at` integer,
	`version` integer NOT NULL,
	PRIMARY KEY(`user_id`, `kind`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `activity_progress_day_idx` ON `activity_progress` (`day`);--> statement-breakpoint
CREATE TABLE `activity_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`content_hash` text NOT NULL,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `activity_reports_received_at_idx` ON `activity_reports` (`received_at`);