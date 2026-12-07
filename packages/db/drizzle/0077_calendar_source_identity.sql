ALTER TABLE "calendar_event_link" DROP CONSTRAINT "calendar_event_link_workspace_id_user_id_google_event_id_pk";--> statement-breakpoint
ALTER TABLE "calendar_event_link" ADD COLUMN "calendar_key" text DEFAULT 'unverified' NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_event_link" ADD CONSTRAINT "calendar_event_link_pkey" PRIMARY KEY("workspace_id","user_id","calendar_key","google_event_id");--> statement-breakpoint
ALTER TABLE "calendar_sync_state" ADD COLUMN "calendar_key" text;