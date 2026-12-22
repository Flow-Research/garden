SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "source_document_key" text;--> statement-breakpoint
ALTER TABLE "brain_write_proposal" ADD COLUMN "source_document_revision" text;