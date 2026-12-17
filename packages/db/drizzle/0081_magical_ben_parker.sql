-- The foreign keys below block writes to "user" and "organization". If either
-- table is busy, fail the deploy rather than queue every later write behind it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "drive_sync_folder" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"folder_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drive_sync_folder_workspace_id_user_id_folder_id_pk" PRIMARY KEY("workspace_id","user_id","folder_id")
);
--> statement-breakpoint
ALTER TABLE "drive_sync_folder" ADD CONSTRAINT "drive_sync_folder_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_sync_folder" ADD CONSTRAINT "drive_sync_folder_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;