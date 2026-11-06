-- File versions: a file (`attachments`) keeps its identity; its bytes become
-- versions (`attachment_versions`), each under its own blob key. Every existing
-- file becomes version 1 with the bytes it already had, then the per-byte columns
-- leave `attachments` so there is one source of truth. `blob_deletions` is the
-- durable queue every byte-dropping path enqueues into. See schema.ts.
CREATE TABLE "attachment_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" text NOT NULL,
	"attachment_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"content_ref" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text,
	"size_bytes" bigint,
	"note" text,
	"restored_from" integer,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by" text,
	"purged_at" timestamp with time zone,
	"purged_by" text
);
--> statement-breakpoint
CREATE TABLE "blob_deletions" (
	"content_ref" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "attachment_versions" ADD CONSTRAINT "attachment_versions_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attachment_versions_n_uq" ON "attachment_versions" USING btree ("attachment_id","n");--> statement-breakpoint
CREATE INDEX "attachment_versions_org_idx" ON "attachment_versions" USING btree ("org_id","attachment_id");--> statement-breakpoint
INSERT INTO "attachment_versions" ("org_id", "attachment_id", "n", "content_ref", "filename", "mime_type", "size_bytes", "created_by", "created_at")
SELECT "org_id", "id", 1, "content_ref", "filename", "mime_type", "size_bytes", "created_by", "created_at" FROM "attachments";--> statement-breakpoint
ALTER TABLE "attachments" DROP COLUMN "content_ref";--> statement-breakpoint
ALTER TABLE "attachments" DROP COLUMN "mime_type";--> statement-breakpoint
ALTER TABLE "attachments" DROP COLUMN "size_bytes";