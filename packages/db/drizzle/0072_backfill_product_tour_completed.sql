-- The product tour is for new users. Accounts that exist when this runs are
-- marked as done so they never see it; rows created afterwards stay NULL.
UPDATE "user"
SET "product_tour_completed_at" = now()
WHERE "product_tour_completed_at" IS NULL;
