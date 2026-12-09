SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"icon" text,
	"status" text DEFAULT 'planned' NOT NULL,
	"priority" text DEFAULT 'none' NOT NULL,
	"lead_type" text,
	"lead_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_id_workspace_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "project_status_check" CHECK ("project"."status" in ('planned', 'in_progress', 'paused', 'completed', 'cancelled')),
	CONSTRAINT "project_priority_check" CHECK ("project"."priority" in ('urgent', 'high', 'medium', 'low', 'none')),
	CONSTRAINT "project_lead_check" CHECK (("project"."lead_type" is null and "project"."lead_id" is null) or ("project"."lead_type" is not null and "project"."lead_type" in ('member', 'agent') and "project"."lead_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_workspace_idx" ON "project" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "issue" ADD CONSTRAINT "issue_project_workspace_fk" FOREIGN KEY ("project_id","workspace_id") REFERENCES "public"."project"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation" ADD CONSTRAINT "automation_project_workspace_fk" FOREIGN KEY ("project_id","workspace_id") REFERENCES "public"."project"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_workspace_project_idx" ON "issue" USING btree ("workspace_id","project_id");--> statement-breakpoint
CREATE INDEX "automation_workspace_project_idx" ON "automation" USING btree ("workspace_id","project_id");
