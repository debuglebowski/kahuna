ALTER TABLE "integration_binding" ADD COLUMN "enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Already-syncing bindings keep syncing; only new ones start off.
UPDATE "integration_binding" SET "enabled" = true WHERE "concept_id" IS NOT NULL;
