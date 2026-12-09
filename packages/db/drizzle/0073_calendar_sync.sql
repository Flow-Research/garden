-- The foreign keys below block writes to "user" and "organization". If either
-- table is busy, fail the deploy rather than queue every later write behind it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "calendar_event_link" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"calendar_key" text NOT NULL,
	"google_event_id" text NOT NULL,
	"meeting_key" text NOT NULL,
	"meeting_item_id" text,
	"cancelled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "calendar_event_link_pkey" PRIMARY KEY("workspace_id","user_id","calendar_key","google_event_id")
);
--> statement-breakpoint
CREATE TABLE "calendar_meeting" (
	"workspace_id" uuid NOT NULL,
	"meeting_key" text NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"attendees_incomplete" boolean DEFAULT false NOT NULL,
	CONSTRAINT "calendar_meeting_workspace_id_meeting_key_pk" PRIMARY KEY("workspace_id","meeting_key")
);
--> statement-breakpoint
CREATE TABLE "calendar_sync_state" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"calendar_key" text,
	"sync_token" text,
	"run_id" text,
	"window_start" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendar_sync_state_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id"),
	CONSTRAINT "calendar_sync_state_status_check" CHECK ("calendar_sync_state"."status" in ('idle', 'syncing', 'failed', 'needs_reconnect'))
);
--> statement-breakpoint
ALTER TABLE "calendar_event_link" ADD CONSTRAINT "calendar_event_link_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_event_link" ADD CONSTRAINT "calendar_event_link_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_meeting" ADD CONSTRAINT "calendar_meeting_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_sync_state" ADD CONSTRAINT "calendar_sync_state_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_sync_state" ADD CONSTRAINT "calendar_sync_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_event_link_meeting_idx" ON "calendar_event_link" USING btree ("workspace_id","meeting_key");