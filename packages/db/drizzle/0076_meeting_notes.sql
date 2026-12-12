-- Bound the workspace foreign-key lock, as in Calendar sync.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "meeting_notes" (
	"workspace_id" uuid NOT NULL,
	"meeting_key" text NOT NULL,
	"file_id" text NOT NULL,
	"lead_user_id" uuid NOT NULL,
	"calendar_key" text NOT NULL,
	"google_event_id" text NOT NULL,
	"modified_time" text,
	"detaching" boolean DEFAULT false NOT NULL,
	CONSTRAINT "meeting_notes_workspace_id_meeting_key_file_id_pk" PRIMARY KEY("workspace_id","meeting_key","file_id")
);
--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD CONSTRAINT "meeting_notes_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meeting_notes_lead_idx" ON "meeting_notes" USING btree ("workspace_id","lead_user_id");--> statement-breakpoint
CREATE INDEX "meeting_notes_file_idx" ON "meeting_notes" USING btree ("workspace_id","file_id");