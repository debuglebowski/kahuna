-- Page dashboards left behind by a deleted concept: every widget on them is
-- configured on ONE concept, and that concept no longer exists (`createConcept`
-- makes such a dashboard, and until now purging the concept never removed it).
-- From here on `ConceptService.purge` removes them itself; this clears the
-- backlog. A dashboard showing anything else (another concept, a widget without
-- a concept) is kept. Widgets are every node whose `type` isn't "group", in
-- both the auto-layout tree and the legacy flat `widgets` list.
WITH page AS (
	SELECT
		d.id,
		d.org_id,
		(SELECT count(*) FROM jsonb_path_query(d.body, 'strict $.** ? (@.type != "group")')) AS widgets,
		(SELECT array_agg(DISTINCT w ->> 'conceptId')
			FROM jsonb_path_query(d.body, 'strict $.** ? (@.type != "group")') AS w) AS concept_ids
	FROM "dashboards" d
	WHERE d.kind = 'page'
), orphan AS (
	SELECT p.id, p.org_id FROM page p
	WHERE p.widgets > 0
		AND cardinality(p.concept_ids) = 1
		AND p.concept_ids[1] IS NOT NULL
		AND NOT EXISTS (
			SELECT 1 FROM "concepts" c WHERE c.org_id = p.org_id AND c.id::text = p.concept_ids[1]
		)
), gone AS (
	DELETE FROM "dashboards" d USING orphan o WHERE d.id = o.id
	RETURNING d.id, d.org_id
)
DELETE FROM "access_rules" a USING gone g
WHERE a.org_id = g.org_id AND a.resource_type = 'dashboard' AND a.resource_id = g.id;
