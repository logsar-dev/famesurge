CREATE TABLE `autopilot` (
	`site_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`mode` text DEFAULT 'review' NOT NULL,
	`days` text DEFAULT '[2,4]' NOT NULL,
	`time` text DEFAULT '09:00' NOT NULL,
	`timezone` text DEFAULT 'UTC' NOT NULL,
	`word_count` integer DEFAULT 1200 NOT NULL,
	`images` integer DEFAULT true NOT NULL,
	`auto_topics` integer DEFAULT true NOT NULL,
	`next_write_at` integer,
	`next_slot_at` integer,
	`last_error` text,
	`updated_by` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `autopilot_next_idx` ON `autopilot` (`enabled`,`next_write_at`);--> statement-breakpoint
CREATE TABLE `autopilot_topics` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`keyword` text NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`source` text DEFAULT 'manual' NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`position` integer NOT NULL,
	`post_id` text,
	`slot_at` integer,
	`error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`post_id`) REFERENCES `posts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `autopilot_topics_site_idx` ON `autopilot_topics` (`site_id`,`status`,`position`);
