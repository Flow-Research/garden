SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "brain_publish_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"proposal_id" uuid NOT NULL,
	"operation_key" text NOT NULL,
	"approved_version" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "brain_publish_job_status_check" CHECK ("brain_publish_job"."status" in ('pending', 'published', 'failed')),
	CONSTRAINT "brain_publish_job_version_check" CHECK ("brain_publish_job"."approved_version" >= 0),
	CONSTRAINT "brain_publish_job_attempts_check" CHECK ("brain_publish_job"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "proposal_type" text DEFAULT 'knowledge' NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "source_meeting_item_id" text;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "supporting_passage" text;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "links" jsonb;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "assigned_reviewer_id" uuid;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "review_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "approved_version" integer;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "publish_status" text DEFAULT 'not_required' NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_publish_job" ADD CONSTRAINT "brain_publish_job_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_publish_job" ADD CONSTRAINT "brain_publish_job_proposal_id_brain_write_proposal_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."brain_write_proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "brain_publish_job_proposal_unique" ON "brain_publish_job" USING btree ("proposal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "brain_publish_job_operation_unique" ON "brain_publish_job" USING btree ("workspace_id","operation_key");--> statement-breakpoint
CREATE INDEX "brain_publish_job_due_idx" ON "brain_publish_job" USING btree ("next_attempt_at");--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_assigned_reviewer_id_user_id_fk" FOREIGN KEY ("assigned_reviewer_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_type_check" CHECK ("brain_write_proposal"."proposal_type" in ('knowledge', 'decision'));--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_publish_status_check" CHECK ("brain_write_proposal"."publish_status" in ('not_required', 'pending', 'published', 'failed'));--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_review_version_check" CHECK ("brain_write_proposal"."review_version" >= 0 and ("brain_write_proposal"."approved_version" is null or "brain_write_proposal"."approved_version" >= 0));