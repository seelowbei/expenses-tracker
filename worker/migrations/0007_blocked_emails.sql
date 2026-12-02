CREATE TABLE `blocked_emails` (
	`email` text PRIMARY KEY NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "blocked_emails_normalized" CHECK("blocked_emails"."email" <> '' AND "blocked_emails"."email" = lower(trim("blocked_emails"."email")))
);
