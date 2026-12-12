-- Bound the user foreign-key lock, as in Calendar sync.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD COLUMN "occurred_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD CONSTRAINT "meeting_notes_lead_user_id_user_id_fk" FOREIGN KEY ("lead_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;