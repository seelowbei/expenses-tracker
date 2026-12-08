CREATE TABLE `recurring_expenses` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`category_id` text NOT NULL,
	`merchant` text NOT NULL,
	`currency` text NOT NULL,
	`total_minor` integer NOT NULL,
	`payment_method` text,
	`notes` text,
	`frequency` text NOT NULL,
	`day_of_month` integer NOT NULL,
	`start_date` text NOT NULL,
	`end_date` text,
	`next_due_date` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "recurring_frequency" CHECK("recurring_expenses"."frequency" IN ('monthly', 'quarterly', 'yearly')),
	CONSTRAINT "recurring_day_of_month" CHECK("recurring_expenses"."day_of_month" BETWEEN 1 AND 31)
);
--> statement-breakpoint
CREATE INDEX `idx_recurring_due` ON `recurring_expenses` (`next_due_date`);--> statement-breakpoint
CREATE INDEX `idx_recurring_user` ON `recurring_expenses` (`user_id`);--> statement-breakpoint
ALTER TABLE `ledger_entries` ADD `recurring_id` text REFERENCES recurring_expenses(id) ON DELETE set null;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_ledger_recurring_date` ON `ledger_entries` (`recurring_id`,`txn_date`) WHERE recurring_id IS NOT NULL;