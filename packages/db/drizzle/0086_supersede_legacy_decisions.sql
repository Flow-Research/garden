SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
UPDATE "brain_write_proposal"
SET "status" = 'superseded'
WHERE "status" = 'pending'
  AND "proposal_type" = 'knowledge'
  AND "kind" ~* '^[[:space:]]*decision[[:space:]]*$';
