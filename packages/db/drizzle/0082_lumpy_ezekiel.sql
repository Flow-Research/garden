SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "workspace_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "workspace_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" uuid,
	"dedupe_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_event_scope_check" CHECK (("workspace_event"."scope_kind" = 'workspace' and "workspace_event"."scope_id" is null) or ("workspace_event"."scope_kind" in ('team', 'owner', 'private') and "workspace_event"."scope_id" is not null)),
	CONSTRAINT "workspace_event_type_check" CHECK ("workspace_event"."type" in ('meeting.notes.ready.v1', 'meeting.notes.detached.v1', 'meeting.notes.deleted.v1'))
);
--> statement-breakpoint
CREATE TABLE "workspace_event_consumer" (
	"consumer_id" text PRIMARY KEY NOT NULL,
	"position" bigint DEFAULT 0 NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_event_delivery" (
	"consumer_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"last_error" text,
	"parked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_event_delivery_consumer_id_event_id_pk" PRIMARY KEY("consumer_id","event_id"),
	CONSTRAINT "workspace_event_delivery_state_check" CHECK ("workspace_event_delivery"."state" in ('pending', 'leased', 'done', 'parked'))
);
--> statement-breakpoint
ALTER TABLE "workspace_event_delivery" ADD CONSTRAINT "workspace_event_delivery_event_id_workspace_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."workspace_event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_event_dedupe_idx" ON "workspace_event" USING btree ("workspace_id","type","dedupe_key");--> statement-breakpoint
CREATE INDEX "workspace_event_workspace_seq_idx" ON "workspace_event" USING btree ("workspace_id","seq");--> statement-breakpoint
CREATE INDEX "workspace_event_created_at_idx" ON "workspace_event" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workspace_event_delivery_due_idx" ON "workspace_event_delivery" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "workspace_event_delivery_consumer_seq_idx" ON "workspace_event_delivery" USING btree ("consumer_id","event_seq");