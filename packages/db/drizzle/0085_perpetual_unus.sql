SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "brain_write_proposal" DROP CONSTRAINT "brain_write_proposal_status_check";--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD CONSTRAINT "brain_write_proposal_status_check" CHECK ("brain_write_proposal"."status" in ('pending', 'approved', 'rejected', 'superseded'));