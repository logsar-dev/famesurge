ALTER TABLE `rank_checks` ADD `aio` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `brand_name` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `brand_color` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `brand_logo_key` text;--> statement-breakpoint
CREATE TABLE `ai_settings` (
	`site_id` text PRIMARY KEY NOT NULL,
	`engines` text DEFAULT '["chat_gpt","perplexity"]' NOT NULL,
	`brand` text,
	`country` text,
	`last_run_at` integer,
	`llms_intro` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `ai_prompts` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`prompt` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ai_prompts_site_idx` ON `ai_prompts` (`site_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_prompts_uniq` ON `ai_prompts` (`site_id`,`prompt`);--> statement-breakpoint
CREATE TABLE `ai_checks` (
	`prompt_id` text NOT NULL,
	`date` text NOT NULL,
	`engine` text NOT NULL,
	`mentioned` integer DEFAULT false NOT NULL,
	`cited` integer DEFAULT false NOT NULL,
	`cited_urls` text DEFAULT '[]' NOT NULL,
	`competitors` text DEFAULT '[]' NOT NULL,
	`sources` text DEFAULT '[]' NOT NULL,
	`answer` text DEFAULT '' NOT NULL,
	`cost` real DEFAULT 0 NOT NULL,
	`error` text,
	`checked_at` integer NOT NULL,
	PRIMARY KEY(`prompt_id`, `date`, `engine`),
	FOREIGN KEY (`prompt_id`) REFERENCES `ai_prompts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `link_exchange` (
	`site_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`topics` text DEFAULT '[]' NOT NULL,
	`rel` text DEFAULT 'sponsored' NOT NULL,
	`follow_accepted_at` integer,
	`give_per_month` integer DEFAULT 4 NOT NULL,
	`updated_by` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `link_placements` (
	`id` text PRIMARY KEY NOT NULL,
	`from_site_id` text NOT NULL,
	`from_post_id` text,
	`to_site_id` text NOT NULL,
	`to_url` text NOT NULL,
	`anchor` text NOT NULL,
	`sentence` text NOT NULL,
	`after_paragraph` integer DEFAULT 0 NOT NULL,
	`rel` text NOT NULL,
	`status` text DEFAULT 'requested' NOT NULL,
	`requested_by` text,
	`decided_by` text,
	`decided_at` integer,
	`live_at` integer,
	`last_checked_at` integer,
	`check_error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`from_site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`from_post_id`) REFERENCES `posts`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`to_site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`decided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `link_placements_from_idx` ON `link_placements` (`from_site_id`,`status`);--> statement-breakpoint
CREATE INDEX `link_placements_to_idx` ON `link_placements` (`to_site_id`,`status`);--> statement-breakpoint
CREATE TABLE `report_shares` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`month` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `report_shares_token_idx` ON `report_shares` (`token_hash`);--> statement-breakpoint
CREATE INDEX `report_shares_site_idx` ON `report_shares` (`site_id`);
