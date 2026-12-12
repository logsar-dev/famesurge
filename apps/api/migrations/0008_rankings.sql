CREATE TABLE `tracked_keywords` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`keyword` text NOT NULL,
	`location_code` integer NOT NULL,
	`language_code` text DEFAULT 'en' NOT NULL,
	`device` text DEFAULT 'desktop' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tracked_keywords_site_idx` ON `tracked_keywords` (`site_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `tracked_keywords_uniq` ON `tracked_keywords` (`site_id`,`keyword`,`location_code`,`device`);--> statement-breakpoint
CREATE TABLE `rank_checks` (
	`keyword_id` text NOT NULL,
	`date` text NOT NULL,
	`position` integer,
	`url` text,
	`competitors` text DEFAULT '{}' NOT NULL,
	`checked_at` integer NOT NULL,
	PRIMARY KEY(`keyword_id`, `date`),
	FOREIGN KEY (`keyword_id`) REFERENCES `tracked_keywords`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `rank_tasks` (
	`task_id` text PRIMARY KEY NOT NULL,
	`keyword_id` text NOT NULL,
	`date` text NOT NULL,
	`posted_at` integer NOT NULL,
	FOREIGN KEY (`keyword_id`) REFERENCES `tracked_keywords`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `competitors` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`domain` text NOT NULL,
	`last_checked_at` integer,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `competitors_site_idx` ON `competitors` (`site_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `competitors_uniq` ON `competitors` (`site_id`,`domain`);--> statement-breakpoint
CREATE TABLE `competitor_pages` (
	`id` text PRIMARY KEY NOT NULL,
	`competitor_id` text NOT NULL,
	`url` text NOT NULL,
	`is_new` integer DEFAULT false NOT NULL,
	`watched` integer DEFAULT false NOT NULL,
	`title` text,
	`h1` text,
	`word_count` integer,
	`content_hash` text,
	`last_change` text,
	`last_changed_at` integer,
	`first_seen_at` integer NOT NULL,
	FOREIGN KEY (`competitor_id`) REFERENCES `competitors`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `competitor_pages_comp_idx` ON `competitor_pages` (`competitor_id`,`first_seen_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `competitor_pages_uniq` ON `competitor_pages` (`competitor_id`,`url`);
