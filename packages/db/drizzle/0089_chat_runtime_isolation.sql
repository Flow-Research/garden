-- Issue chats used the issue ID as their runtime key, so two members' chats
-- could share one runtime and transcript. Each chat now uses its own ID as the
-- key. The old runtimes may hold several members' messages, so no chat keeps one.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Stops the running Worker from adding an issue-keyed chat before the check exists.
LOCK TABLE "chat_thread" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- These chats' own IDs name an old issue runtime, so they need new IDs.
CREATE TEMPORARY TABLE "chat_thread_new_id" ON COMMIT DROP AS
SELECT "id" AS "old_id", gen_random_uuid() AS "new_id"
FROM "chat_thread"
WHERE ("runtime_kind" = 'issue_run' AND "runtime_key" = "id")
  OR "id" IN (SELECT "id" FROM "issue")
  OR "id" IN (SELECT "runtime_key" FROM "chat_thread" WHERE "runtime_key" <> "id");
--> statement-breakpoint
INSERT INTO "chat_thread" (
  "id", "workspace_id", "owner_user_id", "agent_id", "primary_issue_id",
  "runtime_kind", "runtime_key", "title", "last_message", "archived_at",
  "created_at", "updated_at"
)
SELECT
  m."new_id", t."workspace_id", t."owner_user_id", t."agent_id",
  t."primary_issue_id", t."runtime_kind", m."new_id", t."title",
  '', t."archived_at", t."created_at", t."updated_at"
FROM "chat_thread" t
JOIN "chat_thread_new_id" m ON m."old_id" = t."id";
--> statement-breakpoint
UPDATE "document" c SET "thread_id" = m."new_id"
FROM "chat_thread_new_id" m WHERE c."thread_id" = m."old_id";
--> statement-breakpoint
UPDATE "decide_analysis_run" c SET "thread_id" = m."new_id"
FROM "chat_thread_new_id" m WHERE c."thread_id" = m."old_id";
--> statement-breakpoint
UPDATE "permission_request" c SET "thread_id" = m."new_id"
FROM "chat_thread_new_id" m WHERE c."thread_id" = m."old_id";
--> statement-breakpoint
UPDATE "agent_proposal_request" c SET "thread_id" = m."new_id"
FROM "chat_thread_new_id" m WHERE c."thread_id" = m."old_id";
--> statement-breakpoint
UPDATE "chat_message_rating" c SET "thread_id" = m."new_id"
FROM "chat_thread_new_id" m WHERE c."thread_id" = m."old_id";
--> statement-breakpoint
DELETE FROM "chat_thread" t
USING "chat_thread_new_id" m WHERE t."id" = m."old_id";
--> statement-breakpoint
UPDATE "chat_thread" SET "runtime_key" = "id", "last_message" = ''
WHERE "runtime_key" <> "id";
--> statement-breakpoint
DROP INDEX "chat_thread_runtime_idx";--> statement-breakpoint
ALTER TABLE "chat_thread" ADD CONSTRAINT "chat_thread_runtime_key_is_id" CHECK ("chat_thread"."runtime_key" = "chat_thread"."id");--> statement-breakpoint
ALTER TABLE "chat_thread" ADD CONSTRAINT "chat_thread_id_is_not_issue_id" CHECK ("chat_thread"."id" is distinct from "chat_thread"."primary_issue_id");