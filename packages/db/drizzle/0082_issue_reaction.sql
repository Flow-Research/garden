-- The foreign keys below block writes to "organization", "issue" and
-- "issue_comment". If one is busy, fail the deploy rather than queue every
-- later write behind it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "issue_reaction" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"issue_id" uuid,
	"comment_id" uuid,
	"actor_type" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_reaction_target_check" CHECK (("issue_reaction"."issue_id" is not null) <> ("issue_reaction"."comment_id" is not null)),
	CONSTRAINT "issue_reaction_actor_type_check" CHECK ("issue_reaction"."actor_type" in ('member', 'agent'))
);
--> statement-breakpoint
ALTER TABLE "issue_reaction" ADD CONSTRAINT "issue_reaction_workspace_id_organization_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_reaction" ADD CONSTRAINT "issue_reaction_issue_id_issue_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_reaction" ADD CONSTRAINT "issue_reaction_comment_id_issue_comment_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."issue_comment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_reaction_issue_actor_emoji_unique" ON "issue_reaction" USING btree ("issue_id","actor_type","actor_id","emoji");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_reaction_comment_actor_emoji_unique" ON "issue_reaction" USING btree ("comment_id","actor_type","actor_id","emoji");