CREATE TABLE `review_reason_streaks` (
	`user_id` text NOT NULL,
	`merchant_key` text NOT NULL,
	`mime_type` text NOT NULL,
	`currency` text NOT NULL,
	`reason` text NOT NULL,
	`streak` integer NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `merchant_key`, `mime_type`, `currency`, `reason`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `receipts` ADD `suppressed_reasons` text;