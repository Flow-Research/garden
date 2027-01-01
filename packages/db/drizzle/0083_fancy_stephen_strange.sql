ALTER TABLE "connector_sync_run" ADD COLUMN "last_copied" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "connector_sync_run" ADD COLUMN "last_skipped" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "connector_sync_run" ADD COLUMN "last_deleted" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "connector_sync_run" ADD COLUMN "last_failed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "connector_sync_run" ADD CONSTRAINT "connector_sync_run_counts_check" CHECK ("connector_sync_run"."last_copied" >= 0 and "connector_sync_run"."last_skipped" >= 0 and "connector_sync_run"."last_deleted" >= 0 and "connector_sync_run"."last_failed" >= 0);