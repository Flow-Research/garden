SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "chat_message_rating" (
	"thread_id" uuid NOT NULL,
	"message_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"rating" text NOT NULL,
	"model_id" text,
	"trace_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_message_rating_thread_id_user_id_message_id_pk" PRIMARY KEY("thread_id","user_id","message_id"),
	CONSTRAINT "chat_message_rating_value_check" CHECK ("chat_message_rating"."rating" in ('up', 'down'))
);
--> statement-breakpoint
ALTER TABLE "chat_message_rating" ADD CONSTRAINT "chat_message_rating_thread_id_chat_thread_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chat_thread"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_message_rating" ADD CONSTRAINT "chat_message_rating_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;