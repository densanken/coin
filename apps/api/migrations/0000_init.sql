CREATE TABLE `balances` (
	`user_id` text PRIMARY KEY NOT NULL,
	`balance` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "balances_balance_check" CHECK("balances"."balance" >= 0)
);
--> statement-breakpoint
CREATE TABLE `discord_accounts` (
	`discord_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `discord_accounts_user_id_idx` ON `discord_accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text NOT NULL,
	`from_user_id` text,
	`to_user_id` text,
	`amount` integer NOT NULL,
	`memo` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`from_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "transactions_amount_check" CHECK(typeof("transactions"."amount") = 'integer' AND "transactions"."amount" > 0),
	CONSTRAINT "transactions_users_check" CHECK(("transactions"."from_user_id" IS NOT NULL OR "transactions"."to_user_id" IS NOT NULL) AND ("transactions"."from_user_id" IS NULL OR "transactions"."to_user_id" IS NULL OR "transactions"."from_user_id" <> "transactions"."to_user_id"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `transactions_idempotency_key_unique` ON `transactions` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `transactions_from_user_id_idx` ON `transactions` (`from_user_id`);--> statement-breakpoint
CREATE INDEX `transactions_to_user_id_idx` ON `transactions` (`to_user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`oidc_sub` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_oidc_sub_unique` ON `users` (`oidc_sub`);