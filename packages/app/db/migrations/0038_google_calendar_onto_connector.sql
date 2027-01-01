-- Google Calendar moves onto the generic connector substrate (0035), like Linear
-- in 0036. Before the mirror table and the per-connection concept columns go:
--   1. each connection's Event concept becomes its `event` binding (same concept,
--      same field ids);
--   2. each mirrored event record is linked to its Google event id. Anything this
--      misses is adopted by its Event ID field on the next pull.
-- The syncToken is deliberately NOT carried over: the first pull re-lists the
-- last year, so every live event is re-confirmed against its record once.
INSERT INTO "integration_binding" ("org_id", "connector", "connection_id", "object_type", "concept_id", "field_map")
SELECT "org_id", 'google.calendar', "id"::text, 'event', "concept_id", "field_map"
FROM "google_connection" WHERE "concept_id" IS NOT NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "integration_link" ("binding_id", "org_id", "external_id", "record_id", "external_updated_at")
SELECT DISTINCT ON (b."id", e."google_event_id") b."id", b."org_id", e."google_event_id", v."record_id", e."google_updated_at"
FROM "integration_binding" b
JOIN "google_calendar_event" e ON e."connection_id"::text = b."connection_id"
JOIN "record_versions" v ON v."org_id" = b."org_id" AND v."concept_id"::text = b."concept_id"
  AND v."archived_at" IS NULL AND v."state"->>(b."field_map"->>'externalId') = e."google_event_id"
WHERE b."connector" = 'google.calendar' AND e."deleted_at" IS NULL
  AND e."status" IS DISTINCT FROM 'cancelled'
ORDER BY b."id", e."google_event_id", v."version_seq" DESC
ON CONFLICT DO NOTHING;--> statement-breakpoint
DROP TABLE "google_calendar_event" CASCADE;--> statement-breakpoint
ALTER TABLE "google_calendar_sync" DROP COLUMN "sync_token";--> statement-breakpoint
ALTER TABLE "google_calendar_sync" DROP COLUMN "last_synced_at";--> statement-breakpoint
ALTER TABLE "google_calendar_sync" DROP COLUMN "last_error";--> statement-breakpoint
ALTER TABLE "google_connection" DROP COLUMN "concept_id";--> statement-breakpoint
ALTER TABLE "google_connection" DROP COLUMN "field_map";