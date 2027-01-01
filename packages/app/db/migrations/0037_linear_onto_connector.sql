-- Linear moves onto the generic connector substrate (0035). Before the mirror
-- table and the per-connection concept columns go:
--   1. each connection's Ticket concept becomes its `issue` binding (same concept,
--      same field ids — the next sync adds the new "Linear ID" field);
--   2. each mirrored ticket record is linked to its issue uuid via `linear_issue`
--      (identifier → linear_id). Anything this misses is adopted by identifier on
--      the next pull, so nothing is duplicated either way.
INSERT INTO "integration_binding" ("org_id", "connector", "connection_id", "object_type", "concept_id", "field_map")
SELECT "org_id", 'linear', "id"::text, 'issue', "concept_id", "field_map"
FROM "linear_connection" WHERE "concept_id" IS NOT NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "integration_link" ("binding_id", "org_id", "external_id", "record_id", "external_updated_at")
SELECT DISTINCT ON (b."id", li."linear_id") b."id", b."org_id", li."linear_id", v."record_id", li."updated_at"
FROM "integration_binding" b
JOIN "linear_issue" li ON li."connection_id"::text = b."connection_id"
JOIN "record_versions" v ON v."org_id" = b."org_id" AND v."concept_id"::text = b."concept_id"
  AND v."archived_at" IS NULL AND v."state"->>(b."field_map"->>'identifier') = li."identifier"
WHERE b."connector" = 'linear' AND li."identifier" IS NOT NULL
ORDER BY b."id", li."linear_id", v."version_seq" DESC
ON CONFLICT DO NOTHING;--> statement-breakpoint
DROP TABLE "linear_issue" CASCADE;--> statement-breakpoint
DROP TABLE "linear_webhook_event" CASCADE;--> statement-breakpoint
ALTER TABLE "linear_connection" DROP COLUMN "concept_id";--> statement-breakpoint
ALTER TABLE "linear_connection" DROP COLUMN "field_map";