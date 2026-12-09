ALTER TABLE "integration_binding" ADD COLUMN "scope_limit" integer;--> statement-breakpoint
ALTER TABLE "integration_binding" ADD COLUMN "scope_ids" jsonb;