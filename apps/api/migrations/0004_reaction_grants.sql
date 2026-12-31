CREATE TABLE `reaction_grants` (
	`user_id` text NOT NULL,
	`target` text NOT NULL,
	`at` integer NOT NULL,
	`points` integer NOT NULL,
	PRIMARY KEY(`user_id`, `target`, `at`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `reaction_grants_at_idx` ON `reaction_grants` (`at`);--> statement-breakpoint
DROP TRIGGER `transactions_update_balances`;--> statement-breakpoint
CREATE TABLE `__new_balances` (
	`user_id` text PRIMARY KEY NOT NULL,
	`balance` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_balances`("user_id", "balance") SELECT "user_id", "balance" FROM `balances`;--> statement-breakpoint
DROP TABLE `balances`;--> statement-breakpoint
ALTER TABLE `__new_balances` RENAME TO `balances`;--> statement-breakpoint
CREATE TRIGGER `transactions_update_balances`
AFTER INSERT ON `transactions`
BEGIN
	INSERT INTO `balances` (`user_id`, `balance`)
	SELECT NEW.`to_user_id`, NEW.`amount`
	WHERE NEW.`to_user_id` IS NOT NULL
	ON CONFLICT (`user_id`) DO UPDATE SET `balance` = `balance` + excluded.`balance`;

	INSERT INTO `balances` (`user_id`, `balance`)
	SELECT NEW.`from_user_id`, -NEW.`amount`
	WHERE NEW.`from_user_id` IS NOT NULL
	ON CONFLICT (`user_id`) DO UPDATE SET `balance` = `balance` + excluded.`balance`;
END;
