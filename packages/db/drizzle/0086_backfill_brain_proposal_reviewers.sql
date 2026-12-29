SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
UPDATE "brain_write_proposal" AS "proposal"
SET "assigned_reviewer_id" = CASE
  WHEN "proposal"."scope"->>'kind' = 'user' THEN (
    SELECT "member"."user_id"
    FROM "member"
    WHERE "member"."organization_id" = "proposal"."workspace_id"
      AND "member"."user_id"::text = "proposal"."scope"->>'userId'
    LIMIT 1
  )
  ELSE (
    SELECT "member"."user_id"
    FROM "member"
    WHERE "member"."organization_id" = "proposal"."workspace_id"
    ORDER BY
      CASE "member"."role"
        WHEN 'owner' THEN 0
        WHEN 'admin' THEN 1
        ELSE 2
      END,
      "member"."created_at",
      "member"."id"
    LIMIT 1
  )
END
WHERE "proposal"."assigned_reviewer_id" IS NULL
  AND "proposal"."status" = 'pending'
  AND "proposal"."proposal_type" = 'knowledge';
