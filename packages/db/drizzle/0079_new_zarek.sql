ALTER TABLE "brain_write_proposal" ADD COLUMN "proposal_type" text DEFAULT 'knowledge' NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "source_meeting_item_id" text;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "supporting_passage" text;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "links" jsonb;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "assigned_reviewer_id" uuid;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "review_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "approved_version" integer;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "publish_status" text DEFAULT 'not_required' NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_assigned_reviewer_id_user_id_fk" FOREIGN KEY ("assigned_reviewer_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_type_check" CHECK ("brain_write_proposal"."proposal_type" in ('knowledge', 'decision'));--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_publish_status_check" CHECK ("brain_write_proposal"."publish_status" in ('not_required', 'pending', 'published', 'failed'));--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_review_version_check" CHECK ("brain_write_proposal"."review_version" >= 0 and ("brain_write_proposal"."approved_version" is null or "brain_write_proposal"."approved_version" >= 0));