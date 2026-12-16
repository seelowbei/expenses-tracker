CREATE TABLE `format_rule_contributions` (
	`rule_id` text NOT NULL,
	`receipt_id` text NOT NULL,
	`user_id` text NOT NULL,
	`is_owner` integer NOT NULL,
	`outcome` text NOT NULL,
	`label_signature` text,
	`created_at` text NOT NULL,
	PRIMARY KEY(`rule_id`, `receipt_id`),
	FOREIGN KEY (`rule_id`) REFERENCES `format_rules`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`receipt_id`) REFERENCES `receipts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_format_rule_contributions_user` ON `format_rule_contributions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_format_rule_contributions_receipt` ON `format_rule_contributions` (`receipt_id`);--> statement-breakpoint
CREATE TABLE `format_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`merchant_key` text NOT NULL,
	`mime_type` text NOT NULL,
	`currency` text NOT NULL,
	`kind` text NOT NULL,
	`evidence` text NOT NULL,
	`approved_at` text,
	`disabled_at` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `format_rules_format_kind` ON `format_rules` (`merchant_key`,`mime_type`,`currency`,`kind`,`evidence`);--> statement-breakpoint
ALTER TABLE `receipts` ADD `applied_rule_ids` text;