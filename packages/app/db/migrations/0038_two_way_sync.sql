CREATE TABLE "integration_conflict" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"link_id" uuid NOT NULL,
	"org_id" text NOT NULL,
	"record_id" uuid NOT NULL,
	"kind" text DEFAULT 'field' NOT NULL,
	"field_id" text,
	"local_value" jsonb,
	"remote_value" jsonb,
	"base_value" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text,
	"resolved_by" text,
	CONSTRAINT "integration_conflict_kind_ck" CHECK ("integration_conflict"."kind" IN ('field', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "integration_pending_change" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"link_id" uuid NOT NULL,
	"org_id" text NOT NULL,
	"field_id" text,
	"value" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "integration_conflict" ADD CONSTRAINT "integration_conflict_link_id_integration_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."integration_link"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_pending_change" ADD CONSTRAINT "integration_pending_change_link_id_integration_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."integration_link"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_conflict_open_idx" ON "integration_conflict" USING btree ("org_id","record_id") WHERE "integration_conflict"."resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "integration_pending_change_link_idx" ON "integration_pending_change" USING btree ("link_id","id");