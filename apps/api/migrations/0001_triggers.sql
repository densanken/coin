CREATE TRIGGER `transactions_update_balances`
AFTER INSERT ON `transactions`
BEGIN
	INSERT INTO `balances` (`user_id`, `balance`)
	SELECT NEW.`to_user_id`, NEW.`amount`
	WHERE NEW.`to_user_id` IS NOT NULL
	ON CONFLICT (`user_id`) DO UPDATE SET `balance` = `balance` + excluded.`balance`;

	-- CHECK は ON CONFLICT より先に評価されるので、送り手は upsert ではなく UPDATE で減らす
	SELECT RAISE(ABORT, 'insufficient balance')
	WHERE NEW.`from_user_id` IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM `balances` WHERE `user_id` = NEW.`from_user_id`);

	UPDATE `balances` SET `balance` = `balance` - NEW.`amount`
	WHERE `user_id` = NEW.`from_user_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `transactions_forbid_update`
BEFORE UPDATE ON `transactions`
BEGIN
	SELECT RAISE(ABORT, 'transactions are append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `transactions_forbid_delete`
BEFORE DELETE ON `transactions`
BEGIN
	SELECT RAISE(ABORT, 'transactions are append-only');
END;
