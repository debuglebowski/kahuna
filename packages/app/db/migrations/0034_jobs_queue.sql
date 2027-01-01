-- The durable job queue (see schema.ts `jobs`). Blob deletions move onto it:
-- every still-queued `blob_deletions` row becomes a pending `blob.delete` job
-- here, and 0035 drops the old table.
CREATE TABLE "jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text,
	"kind" text NOT NULL,
	"ordering_key" text,
	"dedupe_key" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 10 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "jobs_status_ck" CHECK ("jobs"."status" IN ('pending', 'running', 'done', 'dead'))
);
--> statement-breakpoint
CREATE INDEX "jobs_due_idx" ON "jobs" USING btree ("run_after","id") WHERE "jobs"."status" IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX "jobs_ordering_idx" ON "jobs" USING btree ("ordering_key","id") WHERE "jobs"."ordering_key" IS NOT NULL AND "jobs"."status" <> 'done';--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_uq" ON "jobs" USING btree ("dedupe_key") WHERE "jobs"."dedupe_key" IS NOT NULL AND "jobs"."status" IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX "jobs_status_idx" ON "jobs" USING btree ("status","kind","org_id");--> statement-breakpoint
INSERT INTO "jobs" ("org_id", "kind", "payload", "dedupe_key", "max_attempts", "attempts", "last_error", "created_at")
SELECT "org_id", 'blob.delete', jsonb_build_object('contentRef', "content_ref"),
  'blob.delete:' || "content_ref", 30, 0, "last_error", "enqueued_at"
FROM "blob_deletions";
