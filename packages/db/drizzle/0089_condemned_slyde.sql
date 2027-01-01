-- The foreign keys below block writes to "user" and "organization". If either
-- table is busy, fail the deploy rather than queue every later write behind it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "connector_sync_choice" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"connector" text NOT NULL,
	"source_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_sync_choice_workspace_id_user_id_connector_source_id_pk" PRIMARY KEY("workspace_id","user_id","connector","source_id")
);
--> statement-breakpoint
CREATE TABLE "connector_sync_item" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"connector" text NOT NULL,
	"item_id" text NOT NULL,
	"version" text NOT NULL,
	"brain_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_sync_item_workspace_id_user_id_connector_item_id_pk" PRIMARY KEY("workspace_id","user_id","connector","item_id")
);
--> statement-breakpoint
CREATE TABLE "connector_sync_run" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"connector" text NOT NULL,
	"cursor" text,
	"run_id" text,
	"status" text DEFAULT 'idle' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"last_copied" integer DEFAULT 0 NOT NULL,
	"last_skipped" integer DEFAULT 0 NOT NULL,
	"last_deleted" integer DEFAULT 0 NOT NULL,
	"last_failed" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_sync_run_workspace_id_user_id_connector_pk" PRIMARY KEY("workspace_id","user_id","connector"),
	CONSTRAINT "connector_sync_run_status_check" CHECK ("connector_sync_run"."status" in ('idle', 'syncing', 'failed', 'needs_reconnect')),
	CONSTRAINT "connector_sync_run_counts_check" CHECK ("connector_sync_run"."last_copied" >= 0 and "connector_sync_run"."last_skipped" >= 0 and "connector_sync_run"."last_deleted" >= 0 and "connector_sync_run"."last_failed" >= 0)
);
--> statement-breakpoint
ALTER TABLE "connector_sync_choice" ADD CONSTRAINT "connector_sync_choice_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_sync_choice" ADD CONSTRAINT "connector_sync_choice_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_sync_item" ADD CONSTRAINT "connector_sync_item_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_sync_item" ADD CONSTRAINT "connector_sync_item_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_sync_run" ADD CONSTRAINT "connector_sync_run_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_sync_run" ADD CONSTRAINT "connector_sync_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;