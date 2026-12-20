SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "issue_work_product" DROP CONSTRAINT "issue_work_product_status_check";--> statement-breakpoint
ALTER TABLE "issue_work_product" ADD CONSTRAINT "issue_work_product_status_check" CHECK ("issue_work_product"."status" in ('draft', 'review', 'approved', 'applying', 'applied', 'superseded'));