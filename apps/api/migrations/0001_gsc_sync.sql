CREATE TABLE `gsc_rows` (
	`site_id` text NOT NULL,
	`date` text NOT NULL,
	`page` text NOT NULL,
	`query` text NOT NULL,
	`clicks` integer NOT NULL,
	`impressions` integer NOT NULL,
	`position` real NOT NULL,
	PRIMARY KEY(`site_id`, `date`, `page`, `query`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `gsc_rows_site_page_idx` ON `gsc_rows` (`site_id`,`page`);--> statement-breakpoint
CREATE INDEX `gsc_rows_site_query_idx` ON `gsc_rows` (`site_id`,`query`);--> statement-breakpoint
CREATE TABLE `gsc_totals` (
	`site_id` text NOT NULL,
	`date` text NOT NULL,
	`clicks` integer NOT NULL,
	`impressions` integer NOT NULL,
	`ctr` real NOT NULL,
	`position` real NOT NULL,
	`fetched_at` integer NOT NULL,
	PRIMARY KEY(`site_id`, `date`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `sites` ADD `gsc_connection_id` text;--> statement-breakpoint
ALTER TABLE `sites` ADD `sync_status` text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE `sites` ADD `sync_error` text;--> statement-breakpoint
ALTER TABLE `sites` ADD `last_synced_at` integer;