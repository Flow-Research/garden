SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- G-05 turns on `emailAndPassword.requireEmailVerification`. Every password
-- account created before that change kept the schema default
-- `email_verified = false`, so without this backfill those people would be
-- locked out of sign-in and invite acceptance on deploy. They already used the
-- account, so treat the address as confirmed. Accounts created from now on
-- still have to open the emailed link.
UPDATE "user" AS "u"
SET "email_verified" = true
WHERE "u"."email_verified" = false
  AND EXISTS (
    SELECT 1
    FROM "auth_account" AS "a"
    WHERE "a"."user_id" = "u"."id"
      AND "a"."provider_id" = 'credential'
  );
