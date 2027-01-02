SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX "brain_write_proposal_similar_to_idx" ON "brain_write_proposal" USING btree ("similar_to_proposal_id") WHERE "brain_write_proposal"."similar_to_proposal_id" is not null;