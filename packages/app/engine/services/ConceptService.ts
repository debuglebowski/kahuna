import { PgClient } from "@effect/sql-pg"
import { Context, Effect, Layer } from "effect"
import type { ApprovalPolicy, EditReach, RecordViewLayout, TaskSource } from "../domain/types"
import { scopeCanReadConcept } from "../domain/visibility"
import {
  ConceptInUse,
  ConceptNameConflict,
  ConceptNotFound,
  FieldNotFound,
  FieldValidationError,
  LabelNotFound,
  VersioningInUse,
} from "../errors"
import { EventStore } from "./EventStore"
import { LabelService } from "./LabelService"
import { OrgContext } from "./OrgContext"
import { ResourceRulesService } from "./ResourceRulesService"
import { type ConceptRow, toConcept } from "./rows"

/** Derive a stable system key from a display name (lowercase, alnum + underscore). */
const slugify = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "concept"

/** Manages concept definitions (the "types" — Account, Deal, …). */
/** True when a dashboard body (auto-layout tree, or the legacy flat `widgets`
 *  list) holds at least one widget and every widget is configured on `conceptId`. */
export const showsOnlyConcept = (body: unknown, conceptId: string): boolean => {
  const widgets: Array<Record<string, unknown>> = []
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    const n = node as Record<string, unknown>
    const children = Array.isArray(n.children) ? n.children : null
    const legacy = Array.isArray(n.widgets) ? n.widgets : null
    if (children || legacy) {
      for (const c of [...(children ?? []), ...(legacy ?? [])]) walk(c)
      return
    }
    if (typeof n.type === "string") widgets.push(n)
  }
  walk(typeof body === "string" ? JSON.parse(body) : body)
  return widgets.length > 0 && widgets.every((w) => w.conceptId === conceptId)
}

export class ConceptService extends Context.Service<ConceptService>()("engine/ConceptService", {
  make: Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const resourceRules = yield* ResourceRulesService
    const events = yield* EventStore
    const labels = yield* LabelService

    const getByName = (name: string) =>
      Effect.gen(function* () {
        const { orgId } = yield* OrgContext
        const rows = yield* sql<ConceptRow>`
          SELECT * FROM concepts WHERE org_id = ${orgId} AND name = ${name} LIMIT 1`
        const row = rows[0]
        if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: name }))
        return toConcept(row)
      })

    const getById = (id: string) =>
      Effect.gen(function* () {
        const { orgId } = yield* OrgContext
        const rows = yield* sql<ConceptRow>`
          SELECT * FROM concepts WHERE org_id = ${orgId} AND id = ${id} LIMIT 1`
        const row = rows[0]
        if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: id }))
        return toConcept(row)
      })

    /**
     * `getById` for a READ path: fails `ConceptNotFound` when the caller's role may
     * not read the concept.
     *
     * Deliberately a SEPARATE function rather than a gate inside `getById`, because
     * `getById` is also what the write-side guards resolve through
     * (`ensureUnmanagedConcept`, `ensureWritablePatch`) and what every
     * RecordService mutation loads to check `versioningEnabled` / `editReach`.
     * Gating it there would turn "you can't read this" into confusing write
     * failures on concepts a member legitimately writes.
     */
    const getByIdForRead = (id: string) =>
      Effect.gen(function* () {
        const scope = yield* OrgContext
        const concept = yield* getById(id)
        // The visibility column is the DEFAULT; an access rule may open a restricted
        // concept for one role or deny a visible one. See scopeCanReadConcept.
        if (!scopeCanReadConcept(scope, concept.id))
          return yield* Effect.fail(new ConceptNotFound({ concept: id }))
        return concept
      })

    /** Look up a concept by its stable slug (the handle the app pins by). */
    const getBySlug = (slug: string) =>
      Effect.gen(function* () {
        const scope = yield* OrgContext
        const rows = yield* sql<ConceptRow>`
          SELECT * FROM concepts WHERE org_id = ${scope.orgId} AND slug = ${slug} LIMIT 1`
        const row = rows[0]
        if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: slug }))
        const concept = toConcept(row)
        // Only ever reached from a read (`/c/<slug>` resolution), so gate here.
        if (!scopeCanReadConcept(scope, concept.id))
          return yield* Effect.fail(new ConceptNotFound({ concept: slug }))
        return concept
      })

    /** Concepts ordered by name. Archived (archived_at set) are excluded unless
     *  `includeArchived`. With `withCounts`, each concept carries `recordCount` (its
     *  total record versions, live + archived) — what blocks a purge — so the settings
     *  UI can show "N records" on archived concepts and never silently strand them. */
    const list = (
      opts: { readonly includeArchived?: boolean; readonly withCounts?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const scope = yield* OrgContext
        const { orgId } = scope
        const liveOnly = opts.includeArchived ? sql`` : sql` AND archived_at IS NULL`
        // Count RECORDS, not version rows: a versioned concept counts distinct
        // lineages (each record has ≥1 version); a non-versioned concept counts
        // record versions exactly as before (1:1, so the two coincide). Both still count
        // live + archived, so the count keeps blocking a concept purge correctly.
        const countCol = opts.withCounts
          ? sql`, (CASE WHEN c.versioning_enabled
                    THEN (SELECT COUNT(DISTINCT i.record_id)::int FROM record_versions i WHERE i.org_id = c.org_id AND i.concept_id = c.id)
                    ELSE (SELECT COUNT(*)::int FROM record_versions i WHERE i.org_id = c.org_id AND i.concept_id = c.id)
                  END) AS item_count`
          : sql``
        // Unreadable concepts are FILTERED OUT, not an error: this is the read every
        // nav/picker/graph goes through, and a throw would break a whole page rather
        // than just omitting an entry.
        //
        // There is no SQL predicate any more. The old `AND c.visibility = 'visible'`
        // fast path had a subject — a column — and access is now a rule per (concept,
        // role), which cannot be expressed as a WHERE clause without joining the
        // policy back in. So: fetch, then decide per row.
        //
        // Safe here, unlike record lists, ONLY because this query has no LIMIT —
        // dropping rows afterwards cannot skew a count or truncate a page. If a LIMIT
        // is ever added, this filter has to move into the query first.
        const rows = yield* sql<ConceptRow>`
          SELECT c.*${countCol} FROM concepts c
          WHERE c.org_id = ${orgId}${liveOnly} ORDER BY c.name ASC`
        return rows.map(toConcept).filter((c) => scopeCanReadConcept(scope, c.id))
      })

    const create = (input: {
      readonly name: string
      // Optional plural display label; the UI create flow omits it (singular
      // only), but the seed supplies sensible plurals for the built-in concepts.
      readonly pluralName?: string | null
      readonly description?: string
      readonly icon?: string | null
      readonly color?: string | null
      // Connector-owned "managed concept" kind (e.g. "linear", "google.gmail");
      // null/omitted for a normal user concept. Set only by integration sync.
      readonly managedBy?: string | null
      /** Per-role `view` chosen in the create form; the rest comes from the template. */
      readonly access?: ReadonlyArray<{ readonly roleId: string; readonly view: boolean }>
    }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          // Only live concepts hold a name (the unique index is partial), so an
          // archived concept's name is free to reuse.
          const existing = yield* sql<{ readonly id: string }>`
            SELECT id FROM concepts
            WHERE org_id = ${orgId} AND name = ${input.name} AND archived_at IS NULL LIMIT 1`
          if (existing[0]) return yield* Effect.fail(new ConceptNameConflict({ name: input.name }))
          // Derive a stable, unique slug from the initial name (suffix on collision).
          const all = yield* sql<{ readonly slug: string }>`
            SELECT slug FROM concepts WHERE org_id = ${orgId}`
          const used = new Set(all.map((r) => r.slug))
          const base = slugify(input.name)
          let slug = base
          for (let n = 2; used.has(slug); n++) slug = `${base}_${n}`
          const rows = yield* sql<ConceptRow>`
            INSERT INTO concepts (org_id, slug, name, plural_name, description, icon, color, managed_by)
            VALUES (${orgId}, ${slug}, ${input.name}, ${input.pluralName?.trim() || null}, ${input.description ?? null}, ${input.icon ?? null}, ${input.color ?? null}, ${input.managedBy ?? null})
            RETURNING *`
          const concept = toConcept(rows[0]!)
          yield* events.append({
            subjectKind: "concept",
            subjectId: concept.id,
            eventType: "ConceptCreated",
            payload: { _tag: "ConceptCreated", name: concept.name },
          })
          return concept
        }),
      )

    /**
     * Edit a concept's description, rename it, and/or set its static/default
     * label-id sets. The app refers to concepts by id, so renaming is safe; the
     * (org, name) uniqueness constraint still holds, so a clashing new name
     * fails with ConceptNameConflict. Omitted label arrays are left unchanged
     * (so the name/description "Save" path never wipes the label sets).
     */
    const update = (input: {
      readonly id: string
      readonly description: string | null
      readonly name?: string
      // Omitted → left unchanged; explicit null / blank → cleared.
      readonly pluralName?: string | null
      // Omitted → left unchanged; explicit null → cleared.
      readonly icon?: string | null
      // Omitted → left unchanged; explicit null → cleared.
      readonly color?: string | null
      readonly staticLabelIds?: ReadonlyArray<string>
      readonly defaultLabelIds?: ReadonlyArray<string>
      // Toggle per-concept versioning. Enabling is always allowed (existing
      // record versions are already 1-version published records). Disabling is blocked
      // while any record holds >1 version or an open draft.
      readonly versioningEnabled?: boolean
      // How far back edits reach ('draft' | 'any'); only meaningful when
      // versioning is on. Unlike a versioning DISABLE this needs no guard in
      // either direction: tightening back to 'draft' simply re-freezes published
      // versions, which is always a legal state.
      readonly editReach?: EditReach
      // Which publishes need an approver ('none' | 'all'). No guard either way:
      // an open request stays resolvable after a switch back to 'none'.
      readonly approvalPolicy?: ApprovalPolicy
    }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const current = yield* getById(input.id)
          const name = input.name?.trim()
          const versioningEnabled =
            input.versioningEnabled === undefined
              ? current.versioningEnabled
              : input.versioningEnabled
          const editReach = input.editReach === undefined ? current.editReach : input.editReach
          const approvalPolicy =
            input.approvalPolicy === undefined ? current.approvalPolicy : input.approvalPolicy
          // Guard a disable: refuse if any record has multiple versions or a draft,
          // which would otherwise orphan versions with no defined "latest".
          if (current.versioningEnabled && versioningEnabled === false) {
            const multi = yield* sql<{ readonly count: number | string }>`
              SELECT COUNT(*)::int AS count FROM (
                SELECT record_id FROM record_versions
                WHERE org_id = ${orgId} AND concept_id = ${input.id}
                GROUP BY record_id
                HAVING COUNT(*) > 1 OR bool_or(version_status = 'draft')
              ) x`
            const multiVersionItemCount = Number(multi[0]?.count ?? 0)
            if (multiVersionItemCount > 0) {
              return yield* Effect.fail(
                new VersioningInUse({ conceptId: input.id, multiVersionItemCount }),
              )
            }
          }
          if (name && name !== current.name) {
            const clash = yield* sql<{ readonly id: string }>`
              SELECT id FROM concepts
              WHERE org_id = ${orgId} AND name = ${name} AND archived_at IS NULL AND id <> ${input.id}
              LIMIT 1`
            if (clash[0]) return yield* Effect.fail(new ConceptNameConflict({ name }))
          }
          // Reject any provided label id that isn't a live vocabulary entry.
          const provided = [...(input.staticLabelIds ?? []), ...(input.defaultLabelIds ?? [])]
          if (provided.length > 0) {
            const live = yield* labels.existingIds(provided)
            const missing = provided.find((id) => !live.has(id))
            if (missing) return yield* Effect.fail(new LabelNotFound({ labelId: missing }))
          }
          const finalName = name || current.name
          // Omitted → keep; provided → trim, treating blank as "cleared" (null).
          const pluralName =
            input.pluralName === undefined ? current.pluralName : input.pluralName?.trim() || null
          const icon = input.icon === undefined ? current.icon : input.icon
          const color = input.color === undefined ? current.color : input.color
          const staticIds = [...new Set(input.staticLabelIds ?? current.staticLabelIds)]
          const defaultIds = [...new Set(input.defaultLabelIds ?? current.defaultLabelIds)]
          // Bind the id arrays as JSON text + cast: `sql.json` serialises a
          // top-level array as a Postgres array literal (`{…}`), not jsonb.
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts
            SET description = ${input.description}, name = ${finalName},
                plural_name = ${pluralName}, icon = ${icon}, color = ${color},
                versioning_enabled = ${versioningEnabled}, edit_reach = ${editReach},
                approval_policy = ${approvalPolicy},
                static_label_ids = ${JSON.stringify(staticIds)}::jsonb,
                default_label_ids = ${JSON.stringify(defaultIds)}::jsonb
            WHERE org_id = ${orgId} AND id = ${input.id}
            RETURNING *`
          const row = rows[0]
          if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: input.id }))
          const concept = toConcept(row)
          yield* events.append({
            subjectKind: "concept",
            subjectId: concept.id,
            eventType: "ConceptUpdated",
            payload: {
              _tag: "ConceptUpdated",
              description: concept.description,
              ...(name ? { name: concept.name } : {}),
              ...(input.pluralName !== undefined ? { pluralName: concept.pluralName } : {}),
              ...(input.icon !== undefined ? { icon: concept.icon } : {}),
              ...(input.color !== undefined ? { color: concept.color } : {}),
              ...(input.versioningEnabled !== undefined
                ? { versioningEnabled: concept.versioningEnabled }
                : {}),
              ...(input.editReach !== undefined ? { editReach: concept.editReach } : {}),
              ...(input.approvalPolicy !== undefined
                ? { approvalPolicy: concept.approvalPolicy }
                : {}),
              ...(input.staticLabelIds ? { staticLabelIds: concept.staticLabelIds } : {}),
              ...(input.defaultLabelIds ? { defaultLabelIds: concept.defaultLabelIds } : {}),
            },
          })
          return concept
        }),
      )

    /** Set (or clear) this concept's org-wide default record version-detail layout.
     *  `null` clears the column → record versions render the built-in default preset.
     *  Presentational config (like graph layouts), so it emits no event. Not
     *  admin-gated at the RPC boundary — any member may shape the layout. */
    const setRecordView = (id: string, layout: RecordViewLayout | null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          yield* getById(id) // 404 if missing / cross-org
          // sql.json serialises a top-level array as a Postgres array literal, but
          // the body is an object, so JSON.stringify + ::jsonb is safe here.
          const json = layout ? JSON.stringify(layout) : null
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts SET record_view = ${json}::jsonb
            WHERE org_id = ${orgId} AND id = ${id} RETURNING *`
          const row = rows[0]
          if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: id }))
          return toConcept(row)
        }),
      )

    /** Set (or clear) the field whose value is this concept's record version display
     *  label. `null` clears it (fallback to the first-text-field heuristic). Like
     *  `setRecordView`, presentational config → emits no event. Validates the
     *  field belongs to a LIVE field of this concept (any kind; the picker limits
     *  to scalars, but a stale/relation id is rejected here as a guard). */
    const setTitleField = (id: string, titleFieldId: string | null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          yield* getById(id) // 404 if missing / cross-org
          if (titleFieldId) {
            const f = yield* sql<{ readonly id: string }>`
              SELECT id FROM fields
              WHERE org_id = ${orgId} AND concept_id = ${id} AND id = ${titleFieldId}
                AND archived_at IS NULL LIMIT 1`
            if (!f[0]) return yield* Effect.fail(new FieldNotFound({ fieldId: titleFieldId }))
          }
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts SET title_field_id = ${titleFieldId}
            WHERE org_id = ${orgId} AND id = ${id} RETURNING *`
          const row = rows[0]
          if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: id }))
          return toConcept(row)
        }),
      )

    /** Set (or clear with null) whether this concept's records show in the task
     *  list, and through which fields. Validates every field is a LIVE field of
     *  this concept of the right kind (assignee: single `user`; status: `enum`,
     *  `closedValues` among its options; due: `date`). Presentational → no event. */
    const setTaskSource = (id: string, source: TaskSource | null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          yield* getById(id)
          if (source) {
            const fieldOf = (fieldId: string) =>
              Effect.gen(function* () {
                const f = yield* sql<{ readonly kind: string; readonly config: unknown }>`
                  SELECT kind, config FROM fields
                  WHERE org_id = ${orgId} AND concept_id = ${id} AND id = ${fieldId}
                    AND archived_at IS NULL LIMIT 1`
                if (!f[0]) return yield* Effect.fail(new FieldNotFound({ fieldId }))
                return { kind: f[0].kind, config: (f[0].config ?? {}) as Record<string, unknown> }
              })
            const invalid = (field: string, message: string) =>
              Effect.fail(new FieldValidationError({ field, message }))
            const assignee = yield* fieldOf(source.assigneeFieldId)
            if (assignee.kind !== "user" || assignee.config.multiple === true)
              return yield* invalid("assigneeFieldId", "the assignee must be a single member field")
            if (source.statusFieldId) {
              const status = yield* fieldOf(source.statusFieldId)
              if (status.kind !== "enum")
                return yield* invalid("statusFieldId", "the status must be a choice field")
              const options = Array.isArray(status.config.options)
                ? (status.config.options as ReadonlyArray<unknown>)
                : []
              const unknown = source.closedValues.find((v) => !options.includes(v))
              if (unknown !== undefined)
                return yield* invalid("closedValues", `"${unknown}" is not a status option`)
            } else if (source.closedValues.length > 0)
              return yield* invalid("closedValues", "done values need a status field")
            if (source.dueFieldId) {
              const due = yield* fieldOf(source.dueFieldId)
              if (due.kind !== "date")
                return yield* invalid("dueFieldId", "the due date must be a date field")
            }
          }
          const value = source
            ? sql.json({
                enabled: source.enabled,
                assigneeFieldId: source.assigneeFieldId,
                statusFieldId: source.statusFieldId,
                closedValues: [...new Set(source.closedValues)],
                dueFieldId: source.dueFieldId,
              })
            : null
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts SET task_source = ${value}
            WHERE org_id = ${orgId} AND id = ${id} RETURNING *`
          const row = rows[0]
          if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: id }))
          return toConcept(row)
        }),
      )

    /** Flip the "single record" flag. NARROW BY DESIGN: it only writes the column
     *  and appends the event. The invariant it implies — that the one record
     *  always EXISTS — is not enforceable here, because creating a record needs
     *  RecordService, which depends on this service (a layer cycle). So the
     *  only caller is `RecordService.setConceptSingleRecord`, which owns the
     *  transaction that flips the flag and creates/guards the record together.
     *
     *  Do NOT call this directly from a use-case and do NOT re-expose the flag
     *  through `update()`: either would flip the flag without the record, leaving
     *  a "single-record" concept with nothing in it.
     *
     *  Unlike `setTitleField`/`setRecordView` this DOES emit `ConceptUpdated` —
     *  it's a behavioural change, not presentation, and the event is what nudges
     *  the client's concept cache so sidebars/editors see the flip live. */
    const setSingleRecord = (id: string, singleRecord: boolean) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          yield* getById(id) // 404 if missing / cross-org
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts SET single_record = ${singleRecord}
            WHERE org_id = ${orgId} AND id = ${id} RETURNING *`
          const row = rows[0]
          if (!row) return yield* Effect.fail(new ConceptNotFound({ concept: id }))
          const concept = toConcept(row)
          yield* events.append({
            subjectKind: "concept",
            subjectId: concept.id,
            eventType: "ConceptUpdated",
            payload: {
              _tag: "ConceptUpdated",
              description: concept.description,
              singleRecord: concept.singleRecord,
            },
          })
          return concept
        }),
      )

    /** Archive a concept (soft, restorable): hides it from the live list but keeps
     *  the row and its fields/record versions intact. Idempotent on an archived concept. */
    const archive = (id: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          yield* getById(id) // 404 if missing / cross-org
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts SET archived_at = COALESCE(archived_at, now())
            WHERE org_id = ${orgId} AND id = ${id} RETURNING *`
          yield* events.append({
            subjectKind: "concept",
            subjectId: id,
            eventType: "ConceptArchived",
            payload: { _tag: "ConceptArchived" },
          })
          return toConcept(rows[0]!)
        }),
      )

    /** Restore an archived concept. Fails ConceptNameConflict if its display name
     *  was meanwhile taken by a live concept (the name index is partial). */
    const restore = (id: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const concept = yield* getById(id)
          const clash = yield* sql<{ readonly id: string }>`
            SELECT id FROM concepts
            WHERE org_id = ${orgId} AND name = ${concept.name} AND archived_at IS NULL
              AND id <> ${id} LIMIT 1`
          if (clash[0]) return yield* Effect.fail(new ConceptNameConflict({ name: concept.name }))
          const rows = yield* sql<ConceptRow>`
            UPDATE concepts SET archived_at = NULL WHERE org_id = ${orgId} AND id = ${id}
            RETURNING *`
          yield* events.append({
            subjectKind: "concept",
            subjectId: id,
            eventType: "ConceptRestored",
            payload: { _tag: "ConceptRestored" },
          })
          return toConcept(rows[0]!)
        }),
      )

    /** Permanently delete a concept and its field defs. Refused while ANY record version
     *  (live or archived) still references it — archive or remove those first. */
    const purge = (id: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const concept = yield* getById(id)
          const counts = yield* sql<{ readonly count: number | string }>`
            SELECT COUNT(*)::int AS count FROM record_versions
            WHERE org_id = ${orgId} AND concept_id = ${id}`
          const instanceCount = Number(counts[0]?.count ?? 0)
          if (instanceCount > 0) {
            return yield* Effect.fail(new ConceptInUse({ concept: concept.name, instanceCount }))
          }
          // Mention index rows FK into both `fields` and `records`, so they go first.
          // Zero record versions means this concept's own OUTBOUND rows are already gone
          // with their record versions; what can remain is an INBOUND row — a record in
          // another concept whose document still mentions one of these lineages.
          yield* sql`
            DELETE FROM mentions
            WHERE org_id = ${orgId}
              AND (from_field_id IN (SELECT id FROM fields WHERE org_id = ${orgId} AND concept_id = ${id})
                   OR target_record_id IN (SELECT id FROM records WHERE org_id = ${orgId} AND concept_id = ${id}))`
          yield* sql`DELETE FROM fields WHERE org_id = ${orgId} AND concept_id = ${id}`
          // Zero record versions ⇒ any remaining records rows are empty lineages; clear
          // them so the concept row's FK doesn't block the delete.
          yield* sql`DELETE FROM records WHERE org_id = ${orgId} AND concept_id = ${id}`
          // Record dashboards are per-concept templates (logical FK, no DB cascade);
          // drop them so they don't orphan invisibly when the concept goes.
          yield* sql`DELETE FROM dashboards
            WHERE org_id = ${orgId} AND concept_id = ${id} AND kind = 'record'`
          // So are the page dashboards that show nothing but this concept — the one
          // `createConcept` makes for it, typically. Left behind they'd sit in the
          // sidebar as empty "concept not found" pages. A dashboard that also shows
          // anything else stays; its widgets on this concept just render empty.
          const pages = yield* sql<{ readonly id: string; readonly body: unknown }>`
            SELECT id, body FROM dashboards
            WHERE org_id = ${orgId} AND kind = 'page' AND body::text LIKE ${`%${id}%`}`
          for (const page of pages) {
            if (!showsOnlyConcept(page.body, id)) continue
            yield* sql`DELETE FROM dashboards WHERE org_id = ${orgId} AND id = ${page.id}`
            yield* resourceRules.forget({ resourceType: "dashboard", resourceId: page.id })
          }
          yield* sql`DELETE FROM concepts WHERE org_id = ${orgId} AND id = ${id}`
          // Access rules naming this concept, and the record rules scoped to it.
          // `access_rules.resource_id` has no FK — it points at any of five tables —
          // so nothing else removes these, and once every resource carries a row per
          // role, orphans load into every resolved policy forever.
          yield* resourceRules.forget({ resourceType: "concept", resourceId: id })
          yield* resourceRules.forget({ resourceType: "record", conceptId: id })
          yield* events.append({
            subjectKind: "concept",
            subjectId: id,
            eventType: "ConceptDeleted",
            payload: { _tag: "ConceptDeleted" },
          })
          return concept
        }),
      )

    return {
      create,
      getByName,
      getById,
      getByIdForRead,
      getBySlug,
      list,
      update,
      setRecordView,
      setTitleField,
      setTaskSource,
      setSingleRecord,
      archive,
      restore,
      purge,
    } as const
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([ResourceRulesService.layer, EventStore.layer, LabelService.layer]),
  )
}
