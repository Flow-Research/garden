SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "similar_to_proposal_id" uuid;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_similar_to_proposal_id_brain_write_proposal_id_fk" FOREIGN KEY ("similar_to_proposal_id") REFERENCES "public"."brain_write_proposal"("id") ON DELETE set null ON UPDATE no action;