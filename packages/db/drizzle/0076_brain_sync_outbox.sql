CREATE TABLE "brain_sync_outbox" (
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"last_error" text,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brain_sync_outbox_workspace_id_kind_entity_id_pk" PRIMARY KEY("workspace_id","kind","entity_id"),
	CONSTRAINT "brain_sync_outbox_kind_check" CHECK ("brain_sync_outbox"."kind" in ('person', 'team', 'task', 'project'))
);
--> statement-breakpoint
CREATE INDEX "brain_sync_outbox_due_idx" ON "brain_sync_outbox" USING btree ("next_attempt_at");