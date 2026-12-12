-- Calendar sync locks "calendar_meeting" rows. If one is held, fail the deploy
-- rather than queue every later Calendar write behind this ALTER.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "calendar_meeting" ADD COLUMN "pending_user_ids" uuid[];
