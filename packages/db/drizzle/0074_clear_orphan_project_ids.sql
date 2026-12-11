SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
  issue_count integer;
  automation_count integer;
BEGIN
  LOCK TABLE issue, automation IN SHARE ROW EXCLUSIVE MODE;
  UPDATE issue SET project_id = NULL WHERE project_id IS NOT NULL;
  GET DIAGNOSTICS issue_count = ROW_COUNT;
  UPDATE automation SET project_id = NULL WHERE project_id IS NOT NULL;
  GET DIAGNOSTICS automation_count = ROW_COUNT;
  RAISE NOTICE 'Cleared orphan project references: % issues, % automations', issue_count, automation_count;
END $$;
