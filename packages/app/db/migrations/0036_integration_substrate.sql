CREATE TABLE "integration_audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"connector" text NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"connection_id" text,
	"action" text NOT NULL,
	"status" text DEFAULT 'ok' NOT NULL,
	"subject_kind" text,
	"subject_id" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_binding" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" text NOT NULL,
	"connector" text NOT NULL,
	"connection_id" text NOT NULL,
	"object_type" text NOT NULL,
	"concept_id" text,
	"field_map" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"mode" text DEFAULT 'one_way' NOT NULL,
	"cursor" jsonb,
	"last_sync_at" timestamp with time zone,
	"last_full_sync_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_link" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"binding_id" uuid NOT NULL,
	"org_id" text NOT NULL,
	"external_id" text,
	"record_id" uuid NOT NULL,
	"base_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"external_updated_at" timestamp with time zone,
	"remote_deleted_at" timestamp with time zone,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_webhook_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connector" text NOT NULL,
	"org_id" text,
	"connection_id" text,
	"dedupe_key" text NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "integration_binding" ADD CONSTRAINT "integration_binding_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_link" ADD CONSTRAINT "integration_link_binding_id_integration_binding_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."integration_binding"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_audit_log_org_idx" ON "integration_audit_log" USING btree ("org_id","connector","created_at");--> statement-breakpoint
CREATE INDEX "integration_audit_log_created_idx" ON "integration_audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_binding_object_uq" ON "integration_binding" USING btree ("connector","connection_id","object_type");--> statement-breakpoint
CREATE INDEX "integration_binding_org_idx" ON "integration_binding" USING btree ("org_id","connector");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_link_external_uq" ON "integration_link" USING btree ("binding_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_link_record_uq" ON "integration_link" USING btree ("binding_id","record_id");--> statement-breakpoint
CREATE INDEX "integration_link_record_idx" ON "integration_link" USING btree ("org_id","record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_webhook_event_dedupe_uq" ON "integration_webhook_event" USING btree ("connector","dedupe_key");--> statement-breakpoint
CREATE INDEX "integration_webhook_event_received_idx" ON "integration_webhook_event" USING btree ("received_at");