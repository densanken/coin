CREATE TABLE `activity_progress` (
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`window_start` integer NOT NULL,
	`units` integer NOT NULL,
	`points` integer NOT NULL,
	`last_at` integer NOT NULL,
	`last_report_id` text NOT NULL,
	PRIMARY KEY(`user_id`, `kind`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
) WITHOUT ROWID;
