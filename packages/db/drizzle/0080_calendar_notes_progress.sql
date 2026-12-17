SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "calendar_sync_state" ADD COLUMN "notes_run_id" text;--> statement-breakpoint
ALTER TABLE "calendar_sync_state" ADD COLUMN "week_notes_through" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_sync_state" ADD COLUMN "full_notes_through" timestamp with time zone DEFAULT now() NOT NULL;
