-- The foreign key below blocks writes to "organization". If it is busy, fail
-- the deploy rather than queue every later write behind it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "meeting_approval" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"file_id" text NOT NULL,
	"meeting_keys" text[] NOT NULL,
	"modified_time" text NOT NULL,
	"content_hash" text NOT NULL,
	"organizer_member_ids" uuid[] NOT NULL,
	"consented_member_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"requested_at" timestamp with time zone,
	"status" text DEFAULT 'awaiting_organizer' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "meeting_approval_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	CONSTRAINT "meeting_approval_status_check" CHECK ("meeting_approval"."status" in ('awaiting_organizer', 'kept_private', 'pending', 'approved', 'rejected', 'superseded')),
	CONSTRAINT "meeting_approval_consent_check" CHECK ("meeting_approval"."consented_member_ids" <@ "meeting_approval"."organizer_member_ids"
        and ("meeting_approval"."requested_at" is not null) = (cardinality("meeting_approval"."organizer_member_ids") > 0 and "meeting_approval"."organizer_member_ids" <@ "meeting_approval"."consented_member_ids")
        and ("meeting_approval"."status" = 'superseded' or
          ("meeting_approval"."status" in ('pending', 'approved', 'rejected')) = ("meeting_approval"."requested_at" is not null)))
);
--> statement-breakpoint
ALTER TABLE "meeting_notes" ADD COLUMN "organizer_user_id" uuid;--> statement-breakpoint
ALTER TABLE "meeting_approval" ADD CONSTRAINT "meeting_approval_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_approval_pending_idx" ON "meeting_approval" USING btree ("workspace_id","file_id") WHERE "meeting_approval"."status" in ('awaiting_organizer', 'pending');