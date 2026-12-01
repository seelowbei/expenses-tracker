CREATE TABLE `usage_events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`receipt_id` text,
	`kind` text NOT NULL,
	`day` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`receipt_id`) REFERENCES `receipts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_usage_events_user_day` ON `usage_events` (`user_id`,`day`);--> statement-breakpoint
CREATE INDEX `idx_usage_events_receipt_kind` ON `usage_events` (`receipt_id`,`kind`);--> statement-breakpoint
-- Receipts accepted before the allowance existed each used one slot, on the Singapore day (UTC+8) they were uploaded.
INSERT INTO `usage_events` (`id`, `user_id`, `receipt_id`, `kind`, `day`, `created_at`)
SELECT lower(hex(randomblob(16))), `user_id`, `id`, 'upload', date(`created_at`, '+8 hours'), `created_at`
FROM `receipts`
WHERE `drive_file_id` IS NOT NULL OR `error` = 'drive_file_missing';
