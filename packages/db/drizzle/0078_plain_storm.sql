-- Calendar sync locks "calendar_meeting" rows and the foreign keys lock
-- organization and user. Fail the deploy rather than queue writes behind it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "meeting_notes" (
	"workspace_id" uuid NOT NULL,
	"meeting_key" text NOT NULL,
	"file_id" text NOT NULL,
	"lead_user_id" uuid NOT NULL,
	"calendar_key" text NOT NULL,
	"google_event_id" text NOT NULL,
	"occurred_at" timestamp with time zone,
	"modified_time" text,
	"detaching" boolean DEFAULT false NOT NULL,
	CONSTRAINT "meeting_notes_workspace_id_meeting_key_file_id_pk" PRIMARY KEY("workspace_id","meeting_key","file_id")
);
--> statement-breakpoint
ALTER TABLE "calendar_meeting" ADD COLUMN "pending_user_ids" uuid[];--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD CONSTRAINT "meeting_notes_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD CONSTRAINT "meeting_notes_lead_user_id_user_id_fk" FOREIGN KEY ("lead_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meeting_notes_lead_idx" ON "meeting_notes" USING btree ("workspace_id","lead_user_id");--> statement-breakpoint
CREATE INDEX "meeting_notes_file_idx" ON "meeting_notes" USING btree ("workspace_id","file_id");