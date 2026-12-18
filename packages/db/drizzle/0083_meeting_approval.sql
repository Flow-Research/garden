SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "meeting_approval" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"file_id" text NOT NULL,
	"meeting_keys" text[] NOT NULL,
	"modified_time" text NOT NULL,
	"content_hash" text NOT NULL,
	"submitted_by_member_id" uuid,
	"requested_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "meeting_approval_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	CONSTRAINT "meeting_approval_status_check" CHECK ("meeting_approval"."status" in ('kept_private', 'pending', 'approved', 'rejected', 'superseded')),
	CONSTRAINT "meeting_approval_consent_check" CHECK (("meeting_approval"."submitted_by_member_id" is null) = ("meeting_approval"."requested_at" is null)
        and ("meeting_approval"."status" <> 'approved' or "meeting_approval"."submitted_by_member_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "calendar_meeting" ADD COLUMN "attendee_user_ids" uuid[];--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD COLUMN "organizer_user_id" uuid;--> statement-breakpoint
ALTER TABLE "meeting_approval" ADD CONSTRAINT "meeting_approval_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_approval_pending_idx" ON "meeting_approval" USING btree ("workspace_id","file_id") WHERE "meeting_approval"."status" = 'pending';