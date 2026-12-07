import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import {
  type AccessAction,
  type AccessCondition,
  AccessDenied,
  type AccessResource,
  type AccessResourceType,
  AccessRoleService,
  type AddVersionInput,
  type AnnotationField,
  AnnotationFieldService,
  AnnotationService,
  type AnnotationType,
  type ApprovalPolicy,
  type Attachment,
  AttachmentService,
  type AttachmentVersion,
  AUTOMATION_ACTOR_PREFIX,
  type Automation,
  type AutomationAction,
  type AutomationRun,
  AutomationService,
  type AutomationTrigger,
  ComputedFields,
  ConceptService,
  type ConditionMatch,
  type DashboardBody,
  DashboardService,
  decide,
  type EditReach,
  type EngineServices,
  EventStore,
  explainDecision,
  type FieldConfig,
  type FieldKind,
  FieldService,
  FieldValidationError,
  type GraphLayoutPositions,
  GraphLayoutService,
  type GraphStyleDoc,
  LABELS_KEY,
  type Label,
  LabelService,
  type ListTasksFilter,
  layer0Rules,
  MAX_MENTIONS_PER_DOC,
  ManagedConceptReadonly,
  MemberService,
  MentionService,
  type Note,
  OrgContext,
  OrgSettingsService,
  PolicyService,
  QueryService,
  RecordService,
  type RecordVersion,
  type RecordViewLayout,
  type RecordViewPrefsBody,
  RelationService,
  type RichTextValue,
  type SidebarCondition,
  type SidebarViewBody,
  SidebarViewService,
  type Task,
  type TaskPriority,
  TaskPriorityService,
  type TaskSource,
  type TaskStatus,
  type TaskStatusCategory,
  TaskStatusService,
  type UploadOwner,
} from "#engine"
// The runner owns the dry-run evaluation (it also owns trigger matching and the
// shared condition evaluator); this is the only import of it from a use-case, and
// it does not import back — no cycle.
import { dryRun } from "./automations"
import {
  queuePush,
  syncedFieldLocks,
  type TwoWayTarget,
  twoWayTargetFor,
} from "./integrations/twoWay"

/** All use-cases return engine effects (R = OrgContext | EngineServices) for runScoped. */
type UC<A, E = unknown> = Effect.Effect<A, E, OrgContext | EngineServices>
/** A use-case that may open its own transaction. */
type TxUC<A> = Effect.Effect<A, unknown, OrgContext | EngineServices | PgClient.PgClient>

// ── managed-concept guard ─────────────────────────────────────────────────────
// A connector-managed concept's schema + record versions are owned by an integration
// sync; the sync path calls the engine services directly (runEngineOrThrow),
// never through these use-cases, so it stays free to write. At the use-case
// boundary the guard is FIELD-LEVEL: synced fields (Field.managedBy set) and the
// record lifecycle stay read-only, but members may add + edit their OWN fields
// (managedBy null) — e.g. a status on a synced email. Discriminated by the typed
// `managedBy` kind on the concept/field — never by name.

const ensureUnmanagedConcept = (conceptId: string): UC<void> =>
  Effect.flatMap(ConceptService, (c) => c.getById(conceptId)).pipe(
    Effect.flatMap((concept) =>
      concept.managedBy
        ? Effect.fail(
            new ManagedConceptReadonly({ concept: concept.name, managedBy: concept.managedBy }),
          )
        : Effect.void,
    ),
  )

const ensureUnmanagedRecordVersion = (recordVersionId: string): UC<void> =>
  Effect.flatMap(RecordService, (i) => i.get(recordVersionId)).pipe(
    Effect.flatMap((inst) => ensureUnmanagedConcept(inst.conceptId)),
    // get() is live-only; if the record version is archived/gone, skip the guard and let
    // the real mutation surface the proper RecordVersionNotFound. Live managed record versions
    // (the case that matters) are still covered by create/archive guards.
    Effect.catch((e) =>
      (e as { _tag?: string })?._tag === "RecordVersionNotFound" ? Effect.void : Effect.fail(e),
    ),
  )

// Block a SCHEMA edit (rename/config/archive/delete) to a connector-SYNCED field;
// a user-added field on the same concept (managedBy null) stays editable.
const ensureUnmanagedField = (fieldId: string): UC<void> =>
  Effect.flatMap(FieldService, (f) => f.getById(fieldId)).pipe(
    Effect.flatMap((field) =>
      field.managedBy
        ? Effect.flatMap(ConceptService, (c) => c.getById(field.conceptId)).pipe(
            Effect.flatMap((concept) =>
              Effect.fail(
                new ManagedConceptReadonly({
                  concept: concept.name,
                  managedBy: field.managedBy as string,
                }),
              ),
            ),
          )
        : Effect.void,
    ),
  )

// For a record version VALUE write to specific keys: a managed concept accepts the
// write only when every touched key is a user-added (unmanaged) field — so a
// member can set their own fields on a synced record while the integration's
// fields stay read-only. Unmanaged concepts pass freely (no field is managed); a
// missing/archived record version skips the guard (the real mutation surfaces the
// proper RecordVersionNotFound). Keyed by field id; non-field keys (e.g. __labels) pass.
//
// TWO-WAY: when the record is synced by a binding in mode "two_way", that
// connector's WRITABLE fields are editable too. The guard then returns the sync
// target, and the caller saves the edit and queues its push in one transaction.
const ensureWritablePatch = (
  recordVersionId: string,
  keys: ReadonlyArray<string>,
): TxUC<TwoWayTarget | null> =>
  Effect.gen(function* () {
    const inst = yield* Effect.flatMap(RecordService, (i) => i.get(recordVersionId))
    const concept = yield* Effect.flatMap(ConceptService, (c) => c.getById(inst.conceptId))
    const { orgId } = yield* OrgContext
    // Locked = the connector's own fields (its concept), plus whatever this
    // record's live links sync (a member concept mapped onto by a connector).
    const locks = yield* syncedFieldLocks(orgId, inst.recordId)
    const managed = new Set(locks?.fieldIds ?? [])
    if (concept.managedBy) {
      const fields = yield* Effect.flatMap(FieldService, (f) =>
        f.listFields(concept.id, { includeArchived: true }),
      )
      for (const fd of fields) if (fd.managedBy) managed.add(fd.id)
    }
    const touched = keys.filter((k) => managed.has(k))
    if (touched.length === 0) return null
    const target = yield* twoWayTargetFor(orgId, concept.id, inst.recordId)
    if (target && touched.every((k) => target.writable.has(k))) return target
    return yield* Effect.fail(
      new ManagedConceptReadonly({
        concept: concept.name,
        managedBy: concept.managedBy ?? locks?.connector ?? "integration",
      }),
    )
  }).pipe(
    Effect.catch((e) =>
      (e as { _tag?: string })?._tag === "RecordVersionNotFound"
        ? Effect.succeed(null)
        : Effect.fail(e),
    ),
  )

/**
 * Run a record write; when it lands on a two-way synced record, queue the push of
 * its writable fields in the SAME transaction (an edit made while the provider is
 * down is saved and pushed later — never lost, never half-done).
 */
const withPush = (
  target: TwoWayTarget | null,
  keys: ReadonlyArray<string>,
  write: TxUC<RecordVersion>,
): TxUC<RecordVersion> =>
  target === null
    ? write
    : Effect.flatMap(PgClient.PgClient, (sql) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const written = yield* write
            const values: Record<string, unknown> = {}
            for (const k of keys) if (target.writable.has(k)) values[k] = written.state[k] ?? null
            yield* queuePush(target, written.recordId, values)
            return written
          }),
        ),
      )

// A record CREATE in a managed concept: refused, unless the concept is synced
// two-way by exactly one binding that can create remotely — then the record is
// made here and created upstream by the push (it has no remote id until then).
// Values may only touch writable or user-added fields.
const ensureCreatable = (
  conceptId: string,
  keys: ReadonlyArray<string>,
): TxUC<TwoWayTarget | null> =>
  Effect.gen(function* () {
    const concept = yield* Effect.flatMap(ConceptService, (c) => c.getById(conceptId))
    // A member's own concept: creating is always theirs to do; with a two-way
    // binding that can create remotely, the new record is pushed upstream too.
    if (!concept.managedBy) {
      const { orgId } = yield* OrgContext
      return yield* twoWayTargetFor(orgId, concept.id, null)
    }
    const readonly = new ManagedConceptReadonly({
      concept: concept.name,
      managedBy: concept.managedBy,
    })
    const { orgId } = yield* OrgContext
    const target = yield* twoWayTargetFor(orgId, concept.id, null)
    if (!target) return yield* Effect.fail(readonly)
    const fields = yield* Effect.flatMap(FieldService, (f) => f.listFields(concept.id))
    const managed = new Set(fields.filter((fd) => fd.managedBy).map((fd) => fd.id))
    if (keys.some((k) => managed.has(k) && !target.writable.has(k)))
      return yield* Effect.fail(readonly)
    return target
  })

// ── reads ───────────────────────────────────────────────────────────────────

/** The field id that holds a record version's display label ("title"): the concept's
 *  explicit `titleFieldId`, else the first text field (fallback for an as-yet
 *  unconfigured concept). Mirrors the client `instanceLabel`. */
const titleFieldIdOf = (
  titleFieldId: string | null,
  defs: ReadonlyArray<{ readonly id: string; readonly kind: string }>,
): string | undefined => titleFieldId ?? defs.find((f) => f.kind === "text")?.id

export interface ListOpts {
  readonly where?: Record<string, unknown>
  readonly orderBy?: { readonly field: string; readonly dir?: "asc" | "desc" }
  readonly relatedToTo?: { readonly fieldId: string; readonly toId: string }
  readonly limit?: number
  readonly decorate?: boolean
  readonly includeArchived?: boolean
}

/**
 * Gate a read that keys purely off a record id.
 *
 * The annotation + attachment tables (`annotations.subject_id`,
 * `attachments.record_id`) carry no concept column, so their queries cannot filter
 * on visibility themselves — a member holding a restricted record's id could
 * otherwise read its notes, tasks, files and activity. `RecordService.getRecord`
 * carries the concept read gate, so resolving the lineage IS the check.
 *
 * A subject that is not a record at all (annotations have their own ids)
 * falls through rather than denying: the gate must only fire on a real, restricted
 * lineage.
 */
const assertSubjectReadable = (subjectId: string): UC<void> =>
  Effect.gen(function* () {
    const recordVersions = yield* RecordService
    yield* recordVersions
      .getRecord(subjectId)
      .pipe(Effect.catchTag("RecordNotFound", () => Effect.void))
  })

/**
 * Gate a WRITE whose subject is a record.
 *
 * The mirror of `assertSubjectReadable`, and needed for the same reason the record version
 * write gate is (see THE WRITE GATE in engine/services/RecordService.ts): every READ
 * of an annotation was gated while `createNote` / `createTask` named the subject
 * directly and were not. A member could attach content to a record they cannot see.
 *
 * `null` is an ORG-LEVEL annotation — it belongs to no record, so there is nothing HERE
 * to gate; it stays a no-op on purpose. It is NOT "therefore always allowed" any more,
 * though — `createNote`/`createTask` compose this with `assertAllowed` for the null
 * case instead of skipping the gate outright (see there).
 *
 * Deliberately reuses the read gate: "may I write to this subject?" is answered by
 * "may I read it?", so the two can never disagree. Per-annotation mutation rights
 * (author / assignee / admin) are a separate, additional check at the RPC boundary.
 */
const assertSubjectWritable = (subjectId: string | null): UC<void> =>
  subjectId === null ? Effect.void : assertSubjectReadable(subjectId)

/**
 * Gate an action against a resource with no natural entity to resolve first —
 * an org-level task or note — where `assertSubjectReadable` has nothing to
 * delegate to (there is no record).
 *
 * `false` fallback, unconditionally: an explicit rule is what grants this, not
 * silence.
 */
const assertAllowed = (action: AccessAction, resource: AccessResource): UC<void> =>
  Effect.gen(function* () {
    const scope = yield* OrgContext
    const allowed = scope.policy
      ? decide(scope.policy, action, resource, false, { unconditionalOnly: true })
      : false
    if (!allowed) {
      return yield* Effect.fail(new AccessDenied({ resourceType: resource.type, action }))
    }
  })

/** What a file property's value looks like on the wire: enough to list, preview
 *  and download a file without a second round-trip. Never the blob key. */
export interface FileRef {
  readonly id: string
  readonly filename: string
  readonly mimeType: string | null
  readonly sizeBytes: number | null
  readonly createdBy: string | null
  readonly createdAt: Date
}

const toFileRef = (a: Attachment): FileRef => ({
  id: a.id,
  filename: a.filename,
  mimeType: a.mimeType,
  sizeBytes: a.sizeBytes,
  createdBy: a.createdBy,
  createdAt: a.createdAt,
})

/**
 * Project file-property values into `state`, at READ time — the computed-field
 * pattern (`ComputedFields.decorate`). A file property's files are ordinary record
 * attachments linked by `attachments.field_id`; they are never stored in `state`
 * (the engine refuses a write to a file field), so this is the only place the
 * value appears. `multiple` → a `FileRef[]` in position order (absent when empty);
 * single → the one `FileRef` (absent when none), mirroring scalar `multiple`.
 *
 * Keyed by RECORD (lineage), not version: files survive re-publishes, so every
 * version of a record shows the same files.
 *
 * Deliberately at the use-case boundary and never in `toRecordVersion`: a write
 * path that reads state back through a decorated copy would try to persist the
 * value (see the data-loss guard in engine/test/visibility.test.ts).
 */
const withFileValues = (
  rows: ReadonlyArray<RecordVersion>,
  defs: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly config: FieldConfig }>,
  scope: { readonly conceptId: string } | { readonly recordIds: ReadonlyArray<string> },
): UC<ReadonlyArray<RecordVersion>> =>
  Effect.gen(function* () {
    const fileDefs = defs.filter((d) => d.kind === "file")
    if (fileDefs.length === 0 || rows.length === 0) return rows
    const index = yield* (yield* AttachmentService).fieldFiles(scope)
    return rows.map((r) => {
      const byField = index.get(r.recordId)
      const state: Record<string, unknown> = { ...r.state }
      for (const d of fileDefs) {
        delete state[d.id]
        const files = byField?.get(d.id)
        if (!files || files.length === 0) continue
        state[d.id] = d.config.multiple ? files.map(toFileRef) : toFileRef(files[0]!)
      }
      return { ...r, state }
    })
  })

export const listRecords = (
  conceptId: string,
  opts: ListOpts = {},
): UC<ReadonlyArray<RecordVersion>> =>
  Effect.gen(function* () {
    const query = yield* QueryService
    const computed = yield* ComputedFields
    const rows = yield* query.findRecords({
      conceptId,
      where: opts.where,
      orderBy: opts.orderBy,
      relatedToTo: opts.relatedToTo,
      limit: opts.limit,
      includeArchived: opts.includeArchived,
    })
    // Load the concept's field defs ONCE and use them for both jobs below. Without
    // this `decorate` does its own `listFields` per record version — and this path runs
    // with a 50 000-row cap, so that was a real N+1 on the hottest read in the app.
    const defs = opts.decorate ? yield* (yield* FieldService).listFields(conceptId) : []
    if (!opts.decorate) return rows
    const computedRows = yield* Effect.forEach(rows, (r) => computed.decorate(r, defs))
    return yield* withFileValues(computedRows, defs, { conceptId })
  })

export const getRecord = (id: string, decorate = false): UC<RecordVersion> =>
  Effect.gen(function* () {
    const recordVersions = yield* RecordService
    const computed = yield* ComputedFields
    const inst = yield* recordVersions.get(id)
    if (!decorate) return inst
    const defs = yield* (yield* FieldService).listFields(inst.conceptId)
    const [withFiles] = yield* withFileValues([yield* computed.decorate(inst, defs)], defs, {
      recordIds: [inst.recordId],
    })
    return withFiles!
  })

/**
 * One record version plus its detail context: concept, field defs, and every related
 * record version (both directions) with its concept name resolved — for the detail
 * view's "connected things". Dangling relations (target deleted) are skipped.
 */
export const getRecordDetail = (id: string): UC<unknown> =>
  Effect.gen(function* () {
    const recordVersions = yield* RecordService
    const relations = yield* RelationService
    const conceptsSvc = yield* ConceptService
    const fieldsSvc = yield* FieldService
    const computed = yield* ComputedFields
    const labelsSvc = yield* LabelService

    const inst = yield* recordVersions.get(id)
    const [decorated, concept, fieldDefs, inboundFields, outRels, inRels, allConcepts] =
      yield* Effect.all([
        computed.decorate(inst),
        conceptsSvc.getById(inst.conceptId),
        fieldsSvc.listFields(inst.conceptId),
        fieldsSvc.listRelationFieldsTargeting(inst.conceptId),
        relations.listFrom(id),
        relations.listTo(id),
        conceptsSvc.list(),
      ])
    const nameById = new Map(allConcepts.map((c) => [c.id, c.name] as const))
    const titleByConcept = new Map(allConcepts.map((c) => [c.id, c.titleFieldId] as const))

    // Inherited (static) labels come from the concept; the record version's own labels
    // live under the synthetic `__labels` state key. Both resolved to live labels
    // (soft-deleted ids drop out); own labels exclude any already shown as static.
    const ownLabelIds = Array.isArray(inst.state[LABELS_KEY])
      ? (inst.state[LABELS_KEY] as ReadonlyArray<string>)
      : []
    const staticIdSet = new Set(concept.staticLabelIds)
    const [staticLabels, ownLabels] = yield* Effect.all([
      labelsSvc.resolve(concept.staticLabelIds),
      labelsSvc.resolve(ownLabelIds.filter((lid) => !staticIdSet.has(lid))),
    ])

    // Resolve one edge to its display target. Outbound: a pinned ref resolves to
    // its specific version, a general ref to the record's CURRENT latest published
    // (re-resolved here — the shadow `toId` may be stale after a republish).
    // Inbound: the source version (already filtered to published by `listTo`).
    const resolveEntry = (
      rel: {
        id: string
        fieldId: string
        fromId: string
        toRecordId: string
        toVersionId: string | null
      },
      direction: "out" | "in",
    ) =>
      Effect.gen(function* () {
        const pinned = rel.toVersionId !== null
        const otherId =
          direction === "in"
            ? rel.fromId
            : pinned
              ? (rel.toVersionId as string)
              : ((yield* recordVersions.headOf(rel.toRecordId))?.id ?? null)
        const field = yield* fieldsSvc.getById(rel.fieldId)
        // Dangling: a general ref whose record has no live published version, OR a
        // pinned target that is archived/gone (record versions.get is live-only).
        // Surface both as unavailable rather than silently dropping the edge.
        const other = otherId
          ? yield* recordVersions.get(otherId).pipe(Effect.catch(() => Effect.succeed(null)))
          : null
        // A target in a concept this caller may not read: DROP the edge entirely
        // rather than fall into the "(unavailable)" shape below, which would still
        // confirm that a connection exists (and name its concept). `nameById` comes
        // from the filtered `concepts.list()`, so a missing name is the signal.
        if (otherId && !other) {
          const targetRecord = yield* recordVersions
            .getRecord(rel.toRecordId)
            .pipe(Effect.catch(() => Effect.succeed(null)))
          if (!targetRecord) return null
        }
        if (!other) {
          const record = yield* recordVersions
            .getRecord(rel.toRecordId)
            .pipe(Effect.catch(() => Effect.succeed(null)))
          const cId = record?.conceptId ?? ""
          return {
            relationId: rel.id,
            fieldId: rel.fieldId,
            relationName: field.name,
            relationInverseName: field.config.inverseName ?? null,
            relationInversePluralName: field.config.inversePluralName ?? null,
            label: "(unavailable)",
            direction,
            conceptId: cId,
            conceptName: cId ? (nameById.get(cId) ?? cId) : "(unavailable)",
            pinned,
            recordVersion: null,
          }
        }
        const [otherFields, d] = yield* Effect.all([
          fieldsSvc.listFields(other.conceptId),
          computed.decorate(other),
        ])
        // Resolve a display label from the connected concept's title field (its
        // state is keyed by field id; the client lacks these defs).
        const titleId = titleFieldIdOf(titleByConcept.get(other.conceptId) ?? null, otherFields)
        return {
          relationId: rel.id,
          fieldId: rel.fieldId,
          // Decorative labels, resolved from the field def (renameable).
          relationName: field.name,
          relationInverseName: field.config.inverseName ?? null,
          relationInversePluralName: field.config.inversePluralName ?? null,
          label: titleId && d.state[titleId] ? String(d.state[titleId]) : "(untitled)",
          direction,
          conceptId: other.conceptId,
          conceptName: nameById.get(other.conceptId) ?? other.conceptId,
          pinned,
          recordVersion: d,
        }
      }).pipe(Effect.catch(() => Effect.succeed(null)))

    const related = yield* Effect.all([
      Effect.forEach(outRels, (r) => resolveEntry(r, "out")),
      Effect.forEach(inRels, (r) => resolveEntry(r, "in")),
    ]).pipe(Effect.map(([a, b]) => [...a, ...b].filter((x) => x !== null)))

    const [withFiles] = yield* withFileValues([decorated], fieldDefs, {
      recordIds: [inst.recordId],
    })

    return {
      recordVersion: withFiles!,
      concept,
      fields: fieldDefs,
      inboundRelationFields: inboundFields,
      related,
      staticLabels,
      labels: ownLabels,
    }
  })

export const listConcepts = (includeArchived = false, withCounts = false): UC<unknown> =>
  Effect.flatMap(ConceptService, (c) => c.list({ includeArchived, withCounts }))

/** The dashboard a fresh concept starts with: its record version table as one
 *  full-width list widget. An ORDINARY org dashboard — renameable, deletable;
 *  the widget's own `conceptId` config is the only reference to the concept. */
export const conceptDashboardSeed = (conceptId: string): DashboardBody => ({
  widgets: [
    {
      id: crypto.randomUUID(),
      type: "list",
      title: null,
      layout: { x: 0, y: 0, w: 12, h: 7 },
      conceptId,
      conditions: [],
      orderBy: null,
      limit: null,
    },
  ],
})

export const createConcept = (
  name: string,
  color?: string | null,
  access?: ReadonlyArray<{ readonly roleId: string; readonly view: boolean }>,
): UC<unknown> =>
  Effect.gen(function* () {
    yield* assertAllowed("create", { type: "concept" })
    const concepts = yield* ConceptService
    const dashboards = yield* DashboardService
    const concept = yield* concepts.create({ name, color, access })
    // Every concept starts with a dashboard (deletable like any other).
    yield* dashboards.create({
      name: concept.name,
      icon: concept.icon,
      scope: "org",
      body: conceptDashboardSeed(concept.id),
    })
    return concept
  })

export const updateConcept = (
  id: string,
  patch: {
    readonly name?: string
    readonly pluralName?: string | null
    readonly description: string | null
    readonly icon?: string | null
    readonly color?: string | null
    readonly versioningEnabled?: boolean
    readonly editReach?: EditReach
    readonly approvalPolicy?: ApprovalPolicy
    readonly staticLabelIds?: ReadonlyArray<string>
    readonly defaultLabelIds?: ReadonlyArray<string>
  },
): UC<unknown> =>
  Effect.gen(function* () {
    yield* ensureUnmanagedConcept(id)
    return yield* Effect.flatMap(ConceptService, (c) =>
      c.update({
        id,
        name: patch.name,
        pluralName: patch.pluralName,
        description: patch.description,
        icon: patch.icon,
        color: patch.color,
        versioningEnabled: patch.versioningEnabled,
        editReach: patch.editReach,
        approvalPolicy: patch.approvalPolicy,
        staticLabelIds: patch.staticLabelIds,
        defaultLabelIds: patch.defaultLabelIds,
      }),
    )
  })

export const setConceptRecordView = (
  id: string,
  recordView: RecordViewLayout | null,
): UC<unknown> => Effect.flatMap(ConceptService, (c) => c.setRecordView(id, recordView))

/** Show (or stop showing) a concept's records in the task list. Allowed on a
 *  managed concept: it shapes the task list, not the integration's schema/data. */
export const setConceptTaskSource = (id: string, taskSource: TaskSource | null): UC<unknown> =>
  Effect.flatMap(ConceptService, (c) => c.setTaskSource(id, taskSource))

/** Designate (or clear) a concept's title field. Rejected for a managed concept —
 *  the integration owns its title (set at provision time). */
/** Set who may read a concept's records (admin-gated at the RPC boundary). */

export const setConceptTitleField = (id: string, titleFieldId: string | null): UC<unknown> =>
  ensureUnmanagedConcept(id).pipe(
    Effect.andThen(Effect.flatMap(ConceptService, (c) => c.setTitleField(id, titleFieldId))),
  )

/**
 * Turn a concept's "single record" mode on or off. Rejected for a managed concept
 * — an integration syncs N rows into its concepts, so the one-record rule can
 * never hold there.
 *
 * Deliberately NOT folded into `updateConcept`'s batched patch: switching on also
 * CREATES the record, atomically, and `fields` carries that record's initial
 * values (required when the concept has required fields). A second setter on the
 * batch path would flip the flag without the record and without the guard.
 */
export const setConceptSingleRecord = (
  conceptId: string,
  singleRecord: boolean,
  fields?: Record<string, unknown>,
  files?: Readonly<Record<string, ReadonlyArray<string>>>,
): UC<unknown> =>
  ensureUnmanagedConcept(conceptId).pipe(
    Effect.andThen(
      Effect.flatMap(RecordService, (i) =>
        i.setConceptSingleRecord({ conceptId, singleRecord, fields, files }),
      ),
    ),
  )

/**
 * The sole record of a single-record concept, as the SAME `RecordDetail` shape
 * `getRecord` returns — so `/c/<slug>` can render through the ordinary record
 * view with no second assembly to keep in sync. Null when the concept has no
 * record (which shouldn't happen while the flag is on: that's the leak detector,
 * not a normal state).
 *
 * Resolution is `singleRecordOf`, NOT `listRecords(...)[0]` — see its doc
 * comment: a versioned concept's first record is a draft and is invisible to
 * every head-only query.
 */
export const getSingleRecord = (conceptId: string): UC<unknown> =>
  Effect.gen(function* () {
    const recordVersions = yield* RecordService
    const record = yield* recordVersions.singleRecordOf(conceptId)
    if (!record) return null
    return yield* getRecordDetail(record.id)
  })

export const archiveConcept = (id: string): UC<unknown> =>
  ensureUnmanagedConcept(id).pipe(
    Effect.andThen(Effect.flatMap(ConceptService, (c) => c.archive(id))),
  )

export const restoreConcept = (id: string): UC<unknown> =>
  Effect.flatMap(ConceptService, (c) => c.restore(id))

/**
 * Delete a concept — and, for a single-record concept, its one record with it.
 *
 * The project convention is *block, never cascade*: `ConceptService.purge`
 * refuses while any record version exists (`ConceptInUse`), and the UI offers "Archive
 * instead". That stays exactly as it is — no `singleRecord` special-casing inside
 * the engine. But a single-record concept can never reach zero record versions (its
 * record is created with the flag and protected while it's on), so "delete the
 * concept" would be permanently impossible without this one composition.
 *
 * So the cascade lives HERE, at one call site, rather than becoming a general
 * engine capability. It needs its own return type: `UC` excludes `PgClient`
 * (`use-cases.ts` is otherwise non-transactional), and this must be one
 * transaction — purging the record transiently breaks "always exactly one
 * record", which must never be observable. Every inner `withTransaction` nests as
 * a SAVEPOINT, so a failure at any step rolls the whole thing back and the flag
 * stays on.
 *
 * `RecordVersionInUse` from step 2 is deliberately NOT forced through: if live
 * relations point at the record, orphaning them is precisely what the convention
 * exists to prevent. The caller gets the same 409 an ordinary record purge gives.
 */
export const deleteConcept = (
  id: string,
): Effect.Effect<unknown, unknown, OrgContext | EngineServices | PgClient.PgClient> =>
  Effect.gen(function* () {
    yield* ensureUnmanagedConcept(id)
    const concepts = yield* ConceptService
    const concept = yield* concepts.getById(id)
    if (!concept.singleRecord) return yield* concepts.purge(id)

    const sql = yield* PgClient.PgClient
    const recordVersions = yield* RecordService
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const record = yield* recordVersions.singleRecordOf(id)
        // 1. Clear the flag first — `SingleRecordProtected` would otherwise refuse
        //    the record purge (that guard is the whole point of the flag).
        yield* recordVersions.setConceptSingleRecord({ conceptId: id, singleRecord: false })
        // 2. The record's own versions: purge each, newest first. `purge` drops the
        //    `records` lineage (and its files) with the last one, so the concept then
        //    sees a genuinely empty table rather than an orphaned lineage.
        if (record) {
          const versions = yield* recordVersions.listVersions(record.recordId)
          for (const v of [...versions].reverse()) {
            yield* recordVersions.purge({ recordVersionId: v.id })
          }
        }
        // 3. Unchanged engine purge — `instanceCount === 0` now, so it succeeds on
        //    its ordinary path.
        return yield* concepts.purge(id)
      }),
    )
  })

// ── labels (org-wide vocabulary) ───────────────────────────────────────────────

export const listLabels = (includeArchived = false): UC<ReadonlyArray<Label>> =>
  Effect.flatMap(LabelService, (l) => l.list({ includeArchived }))

export const createLabel = (name: string, color?: string | null, primary?: boolean): UC<Label> =>
  Effect.flatMap(LabelService, (l) => l.create({ name, color, primary }))

export const renameLabel = (
  id: string,
  patch: { readonly name?: string; readonly color?: string | null; readonly primary?: boolean },
): UC<Label> =>
  Effect.flatMap(LabelService, (l) =>
    l.rename({ id, name: patch.name, color: patch.color, primary: patch.primary }),
  )

export const archiveLabel = (id: string): UC<Label> =>
  Effect.flatMap(LabelService, (l) => l.archive(id))

export const restoreLabel = (id: string): UC<Label> =>
  Effect.flatMap(LabelService, (l) => l.restore(id))

export const deleteLabel = (id: string): UC<Label> =>
  Effect.flatMap(LabelService, (l) => l.purge(id))

export const listFields = (conceptId: string, includeArchived = false): UC<unknown> =>
  Effect.flatMap(FieldService, (fields) => fields.listFields(conceptId, { includeArchived }))

/** One field by id — the RPC gate uses it to resolve which CONCEPT a field write
 *  belongs to, so "may configure Deals" covers Deals' schema. Unmasked on purpose:
 *  the caller has already passed the read gate for whatever it is about to do, and
 *  masking here would turn a permission check into a 404 for admins. */
export const getField = (id: string): UC<{ readonly conceptId: string }> =>
  Effect.flatMap(FieldService, (f) => f.getById(id)) as UC<{ readonly conceptId: string }>

// ── sidebar views (configurable nav layouts) ───────────────────────────────────

export const listViews: UC<unknown> = Effect.flatMap(SidebarViewService, (s) => s.list())

/**
 * Gated HERE and not in `SidebarViewService`, deliberately — see `createDashboard`,
 * which has the same shape and the sharper reason.
 */
export const createView = (input: {
  readonly name: string
  readonly icon?: string | null
  readonly scope: "personal" | "org"
  readonly body: SidebarViewBody
}): UC<unknown> =>
  assertAllowed("create", { type: "view" }).pipe(
    Effect.andThen(Effect.flatMap(SidebarViewService, (s) => s.create(input))),
  )

export const updateView = (input: {
  readonly id: string
  readonly name?: string
  readonly icon?: string | null
  readonly hidden?: boolean
  readonly scope?: "personal" | "org"
  readonly body?: SidebarViewBody
}): UC<unknown> => Effect.flatMap(SidebarViewService, (s) => s.update(input))

export const deleteView = (id: string): UC<unknown> =>
  Effect.flatMap(SidebarViewService, (s) => s.remove(id))

export const reorderViews = (
  orders: ReadonlyArray<{ readonly id: string; readonly position: number }>,
): UC<unknown> => Effect.flatMap(SidebarViewService, (s) => s.reorder(orders))

// ── dashboards (configurable widget canvases) ──────────────────────────────────

export const listDashboards: UC<unknown> = Effect.flatMap(DashboardService, (s) => s.list())

export const listAllDashboards: UC<unknown> = Effect.flatMap(DashboardService, (s) => s.listAll())

export const listRecordDashboards = (conceptId: string): UC<unknown> =>
  Effect.flatMap(DashboardService, (s) => s.listRecordDashboards(conceptId))

/**
 * Creating a dashboard was open to anyone, at every layer, until this.
 *
 * THE GATE LIVES HERE, NOT IN `DashboardService`. `createConcept` builds the
 * concept's own dashboard by calling `DashboardService.create` directly (see it
 * above), so a gate inside the service would quietly make "create a concept" also
 * require dashboard-create — a coupling nobody asked for and nobody would guess
 * from the error. The use-case layer is exactly the boundary where "a person asked
 * for a dashboard" and "a concept grew one" part company.
 *
 * Untargeted: a dashboard that does not exist has no id to name, so this is the
 * blanket shape and appears as a card rather than a column.
 */
export const createDashboard = (input: {
  readonly name: string
  readonly icon?: string | null
  readonly scope: "personal" | "org"
  readonly body: DashboardBody
  readonly kind?: "page" | "record"
  readonly conceptId?: string | null
}): UC<unknown> =>
  assertAllowed("create", { type: "dashboard" }).pipe(
    Effect.andThen(Effect.flatMap(DashboardService, (s) => s.create(input))),
  )

export const updateDashboard = (input: {
  readonly id: string
  readonly name?: string
  readonly icon?: string | null
  readonly hidden?: boolean
  readonly scope?: "personal" | "org"
  readonly body?: DashboardBody
  readonly conceptId?: string | null
  readonly expectedUpdatedAt?: Date
}): UC<unknown> => Effect.flatMap(DashboardService, (s) => s.update(input))

export const deleteDashboard = (id: string): UC<unknown> =>
  Effect.flatMap(DashboardService, (s) => s.remove(id))

export const reorderDashboards = (
  orders: ReadonlyArray<{ readonly id: string; readonly position: number }>,
): UC<unknown> => Effect.flatMap(DashboardService, (s) => s.reorder(orders))

// ── member deactivation + prefs ──────────────────────────────────────────────────

/** The caller's record version-view layout prefs (own row only by construction). */
export const getRecordViewPrefs: UC<unknown> = Effect.flatMap(MemberService, (m) =>
  m.getViewPrefs(),
)

export const updateRecordViewPrefs = (body: RecordViewPrefsBody): UC<unknown> =>
  Effect.flatMap(MemberService, (m) => m.updateViewPrefs(body))

export const getOrgSettings: UC<unknown> = Effect.flatMap(OrgSettingsService, (s) => s.get())

export const updateOrgSettings = (patch: {
  readonly defaultCurrency?: string | null
}): UC<unknown> => Effect.flatMap(OrgSettingsService, (s) => s.update(patch))

export const listDeactivatedMembers: UC<unknown> = Effect.flatMap(MemberService, (m) =>
  m.listDeactivations(),
)

export const deactivateMember = (userId: string): UC<unknown> =>
  Effect.flatMap(MemberService, (m) => m.deactivate(userId))

export const reactivateMember = (userId: string): UC<unknown> =>
  Effect.flatMap(MemberService, (m) => Effect.map(m.reactivate(userId), () => ({ userId })))

/** The engine half of a member purge (prefs + marker); the membership removal
 *  itself happens in the router against BetterAuth. */
export const purgeMemberData = (userId: string): UC<unknown> =>
  Effect.flatMap(MemberService, (m) => Effect.map(m.purgeMemberData(userId), () => ({ userId })))

// ── concept graph layout (shared canvas positions) ─────────────────────────────

export const getGraphLayout: UC<GraphLayoutPositions> = Effect.flatMap(GraphLayoutService, (s) =>
  s.get(),
)

export const saveGraphLayout = (positions: GraphLayoutPositions): UC<GraphLayoutPositions> =>
  Effect.flatMap(GraphLayoutService, (s) => s.save(positions))

export const getGraphStyle: UC<GraphStyleDoc> = Effect.flatMap(GraphLayoutService, (s) =>
  s.getStyle(),
)

export const saveGraphStyle = (style: GraphStyleDoc): UC<GraphStyleDoc> =>
  Effect.flatMap(GraphLayoutService, (s) => s.saveStyle(style))

export const getRecordGraphLayout = (recordId: string): UC<GraphLayoutPositions> =>
  Effect.flatMap(GraphLayoutService, (s) => s.getForRecord(recordId))

export const saveRecordGraphLayout = (
  recordId: string,
  positions: GraphLayoutPositions,
): UC<GraphLayoutPositions> =>
  Effect.flatMap(GraphLayoutService, (s) => s.saveForRecord(recordId, positions))

/**
 * The concept relationship graph: every concept is a node, and every relation
 * field is a directed edge from its concept to the field's target concept.
 * Edges whose target concept no longer exists (dangling) are dropped.
 * `user`-kind fields point at org members (not a concept) and come back
 * separately as `userEdges`.
 */
export const getConceptGraph: UC<unknown> = Effect.gen(function* () {
  const concepts = yield* Effect.flatMap(ConceptService, (c) => c.list())
  const fields = yield* FieldService
  const fieldsPerConcept = yield* Effect.forEach(concepts, (c) => fields.listFields(c.id))
  const ids = new Set(concepts.map((c) => c.id))
  return {
    nodes: concepts.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      icon: c.icon,
      managedBy: c.managedBy,
    })),
    edges: fieldsPerConcept
      .flat()
      .filter((f) => f.kind === "relation" && !!f.config.target && ids.has(f.config.target))
      .map((f) => ({
        id: f.id,
        from: f.conceptId,
        to: f.config.target as string,
        // Identity is the field id (`id`); these are decorative labels.
        relationType: f.name,
        inverseName: f.config.inverseName ?? null,
        cardinality: f.config.cardinality ?? ("many" as const),
        fieldName: f.name,
      })),
    userEdges: fieldsPerConcept
      .flat()
      .filter((f) => f.kind === "user")
      .map((f) => ({
        id: f.id,
        from: f.conceptId,
        fieldName: f.name,
        multiple: f.config.multiple ?? false,
      })),
  }
})

export const addField = (input: {
  readonly conceptId: string
  readonly name: string
  readonly kind: FieldKind
  readonly config?: FieldConfig
  readonly formula?: string
  readonly icon?: string | null
}): UC<unknown> =>
  // A user-added field is always unmanaged (managedBy null), so any concept —
  // managed or not — accepts it; the synced fields keep their own marker.
  Effect.flatMap(FieldService, (f) => f.addField(input))

export const updateField = (input: {
  readonly id: string
  readonly name?: string
  readonly config?: FieldConfig
  readonly formula?: string | null
  readonly icon?: string | null
}): UC<unknown> =>
  ensureUnmanagedField(input.id).pipe(
    Effect.andThen(Effect.flatMap(FieldService, (f) => f.update(input))),
  )

export const archiveField = (id: string): UC<unknown> =>
  ensureUnmanagedField(id).pipe(Effect.andThen(Effect.flatMap(FieldService, (f) => f.archive(id))))

export const restoreField = (id: string): UC<unknown> =>
  Effect.flatMap(FieldService, (f) => f.restore(id))

export const deleteField = (id: string): UC<unknown> =>
  ensureUnmanagedField(id).pipe(Effect.andThen(Effect.flatMap(FieldService, (f) => f.purge(id))))

export const reorderFields = (
  conceptId: string,
  orders: ReadonlyArray<{ readonly id: string; readonly position: number }>,
): UC<unknown> =>
  // Pure presentation (display order); harmless on a managed concept and lets a
  // member position their own fields among the synced ones.
  Effect.flatMap(FieldService, (f) => f.reorder(conceptId, orders))

export interface FeedItem {
  readonly id: number
  readonly occurredAt: Date
  readonly actor: string | null
  readonly eventType: string
  readonly subjectKind: string
  readonly subjectId: string
  /** Raw event payload — only the per-record activity feed sends it (the
   *  org-wide feeds stay metadata-only). */
  readonly payload?: unknown
  /** For field-edit events: what each patched field held before, folded from
   *  the record version's event stream (events store only the new values). */
  readonly previous?: Record<string, unknown>
}

/**
 * Drop events whose subject the caller may not read.
 *
 * WHY: an event row carries `subject_id`, `event_type` and `actor`. The org-wide reads
 * (`getChanged`, unfiltered `listEvents`) never gated any of it, so a member learned
 * the ids of records changing inside concepts they cannot open, and how often. Same
 * class as the SSE envelope leak closed in `server/stream.ts` — metadata, not values
 * (both these use-cases already drop `payload`), but a leak either way.
 *
 * Resolved through `RecordService.get`, which carries both the concept gate and the
 * record gate — so this filter cannot disagree with what a detail read would allow.
 * Deduped by subject, so a page of edits to one record costs one lookup.
 *
 * Non-record version subjects (labels, task statuses, org config) name no restricted material
 * and pass through untouched.
 */
const dropUnreadableSubjects = <
  T extends { readonly subjectKind: string; readonly subjectId: string },
>(
  events: ReadonlyArray<T>,
): UC<ReadonlyArray<T>> =>
  Effect.gen(function* () {
    const subjects = [
      ...new Set(events.filter((e) => e.subjectKind === "recordVersion").map((e) => e.subjectId)),
    ]
    if (subjects.length === 0) return events
    const recordVersions = yield* RecordService
    // Resolved through `RecordService.get`, which already carries BOTH read gates —
    // so this filter can never disagree with what a detail read would allow. Deduped by
    // subject, so a page of edits to one record costs one lookup.
    const readable = new Map<string, boolean>()
    for (const id of subjects) {
      const ok = yield* recordVersions.get(id).pipe(
        Effect.map(() => true),
        // Archived or purged record versions fail `get` too. Dropping them is right: their
        // events are already unreachable, and keeping them would be a fail-open guess.
        Effect.catch(() => Effect.succeed(false)),
      )
      readable.set(id, ok)
    }
    return events.filter(
      (e) => e.subjectKind !== "recordVersion" || readable.get(e.subjectId) === true,
    )
  })

export const getChanged: UC<ReadonlyArray<FeedItem>> = Effect.flatMap(EventStore, (e) =>
  e.readAllForOrg({ limit: 50 }),
).pipe(
  Effect.flatMap(dropUnreadableSubjects),
  Effect.map((events) =>
    events.map((ev) => ({
      id: ev.id,
      occurredAt: ev.occurredAt,
      actor: ev.actor,
      via: ev.via,
      eventType: ev.eventType,
      subjectKind: ev.subjectKind,
      subjectId: ev.subjectId,
    })),
  ),
)

export const listEvents = (input: {
  readonly conceptId?: string | null
  readonly since?: number
  readonly limit?: number
}): UC<ReadonlyArray<FeedItem>> =>
  Effect.gen(function* () {
    // A named concept is gated like any other read, so asking about a restricted
    // concept fails NotFound rather than returning its event stream.
    if (input.conceptId)
      yield* Effect.flatMap(ConceptService, (c) => c.getByIdForRead(input.conceptId as string))
    const events = yield* Effect.flatMap(EventStore, (e) =>
      e.listEvents({
        conceptId: input.conceptId ?? undefined,
        since: input.since != null ? new Date(input.since) : undefined,
        limit: input.limit,
      }),
    )
    return yield* dropUnreadableSubjects(events)
  })

// ── commands ──────────────────────────────────────────────────────────────────

export const createRecord = (
  conceptId: string,
  fields: Record<string, unknown>,
  files?: Readonly<Record<string, ReadonlyArray<string>>>,
): TxUC<RecordVersion> =>
  Effect.gen(function* () {
    const target = yield* ensureCreatable(conceptId, Object.keys(fields))
    const create = Effect.flatMap(RecordService, (r) => r.create({ conceptId, fields, files }))
    const created = target
      ? yield* Effect.flatMap(PgClient.PgClient, (sql) =>
          sql.withTransaction(Effect.tap(create, (rv) => queuePush(target, rv.recordId, null))),
        )
      : yield* create
    if (!files || Object.keys(files).length === 0) return created
    // Hand back the claimed files as the property values, like a read would.
    const defs = yield* (yield* FieldService).listFields(conceptId)
    const [withFiles] = yield* withFileValues([created], defs, { recordIds: [created.recordId] })
    return withFiles!
  })

export const updateRecord = (
  id: string,
  expectedVersion: number,
  patch: Record<string, unknown>,
): TxUC<RecordVersion> =>
  Effect.flatMap(ensureWritablePatch(id, Object.keys(patch)), (target) =>
    withPush(
      target,
      Object.keys(patch),
      Effect.flatMap(RecordService, (i) =>
        i.update({ recordVersionId: id, expectedVersion, patch }),
      ),
    ),
  )

export const transitionRecord = (
  id: string,
  expectedVersion: number,
  field: string,
  to: string,
): TxUC<RecordVersion> =>
  Effect.flatMap(ensureWritablePatch(id, [field]), (target) =>
    withPush(
      target,
      [field],
      Effect.flatMap(RecordService, (i) =>
        i.transition({ recordVersionId: id, expectedVersion, field, to }),
      ),
    ),
  )

export const archiveRecordVersion = (id: string, expectedVersion: number): UC<RecordVersion> =>
  ensureUnmanagedRecordVersion(id).pipe(
    Effect.andThen(
      Effect.flatMap(RecordService, (i) => i.archive({ recordVersionId: id, expectedVersion })),
    ),
  )

export const restoreRecordVersion = (id: string, expectedVersion: number): UC<RecordVersion> =>
  ensureUnmanagedRecordVersion(id).pipe(
    Effect.andThen(
      Effect.flatMap(RecordService, (i) => i.restore({ recordVersionId: id, expectedVersion })),
    ),
  )

export const deleteRecordVersion = (id: string): UC<RecordVersion> =>
  ensureUnmanagedRecordVersion(id).pipe(
    Effect.andThen(Effect.flatMap(RecordService, (i) => i.purge({ recordVersionId: id }))),
  )

export const linkRelation = (
  fieldId: string,
  fromId: string,
  toId: string,
  properties?: Record<string, unknown>,
): UC<unknown> =>
  Effect.flatMap(RelationService, (r) => r.create({ fieldId, fromId, toId, properties }))

// ── versioning ──────────────────────────────────────────────────────────────

export const listVersions = (recordId: string): UC<ReadonlyArray<RecordVersion>> =>
  Effect.flatMap(RecordService, (i) => i.listVersions(recordId))

export const newVersion = (recordId: string): UC<RecordVersion> =>
  Effect.flatMap(RecordService, (i) => i.newVersion({ recordId }))

/** Release text as sent on publish / info edits. */
type ReleaseInput = {
  readonly name?: string | null
  readonly note?: string | null
  readonly effectiveDate?: string | null
}

/**
 * Publish a draft — or, with an approver, request approval. A request also opens
 * a to-do (annotation task) on the record, assigned to the approver: it's how
 * they learn there's something to sign off, and it shows in their /tasks. Task +
 * request are one transaction, so neither exists without the other. Its id rides
 * the request (`pending.taskId`) so the resolution can close it.
 */
export const publishVersion = (
  input: {
    readonly id: string
    readonly expectedVersion: number
    readonly approverId?: string | null
  } & ReleaseInput,
): TxUC<RecordVersion> =>
  Effect.gen(function* () {
    const records = yield* RecordService
    const base = {
      recordVersionId: input.id,
      expectedVersion: input.expectedVersion,
      name: input.name,
      note: input.note,
      effectiveDate: input.effectiveDate,
      approverId: input.approverId,
    }
    if (!input.approverId) return yield* records.publishVersion(base)
    const sql = yield* PgClient.PgClient
    const annotations = yield* AnnotationService
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* records.get(input.id)
        const concept = yield* Effect.flatMap(ConceptService, (c) => c.getById(current.conceptId))
        const subjects = (yield* resolveTaskSubjects([current.recordId])) as ReadonlyArray<{
          readonly label: string
        }>
        const label = subjects[0]?.label ?? "(untitled)"
        const versionName = input.name?.trim() || `v${current.versionSeq}`
        const task = yield* annotations.createTask({
          subjectId: current.recordId,
          title: `Approve ${concept.name} "${label}" ${versionName}`,
          assignee: input.approverId,
        })
        return yield* records.publishVersion({ ...base, taskId: task.id })
      }),
    )
  })

/** Close the approver's to-do once its request resolves: `done` on approve,
 *  `cancelled` on reject / withdraw (falling back to any `done` status). Runs
 *  AFTER the resolution committed and swallows its own failures — a to-do the
 *  user already deleted or closed must never undo a sign-off. */
const closeApprovalTask = (
  taskId: string | null,
  category: "done" | "cancelled",
): Effect.Effect<void, never, OrgContext | EngineServices> =>
  taskId === null
    ? Effect.void
    : Effect.gen(function* () {
        const annotations = yield* AnnotationService
        const task = yield* annotations.getTask(taskId)
        const statuses = yield* Effect.flatMap(TaskStatusService, (s) => s.list())
        const current = statuses.find((st) => st.id === task.statusId)
        if (current && (current.category === "done" || current.category === "cancelled")) return
        const target =
          statuses.find((st) => st.category === category) ??
          statuses.find((st) => st.category === "done")
        if (!target) return
        yield* annotations.setTaskStatus({
          id: taskId,
          expectedVersion: task.version,
          statusId: target.id,
        })
      }).pipe(Effect.catch(() => Effect.void))

/** Run an approval resolution, then close the request's to-do. The task id is
 *  read BEFORE (resolving clears `pending`). */
const resolveApproval = (
  id: string,
  category: "done" | "cancelled",
  run: (records: RecordService["Service"]) => Effect.Effect<RecordVersion, unknown, OrgContext>,
): UC<RecordVersion> =>
  Effect.gen(function* () {
    const records = yield* RecordService
    const before = yield* records.get(id)
    const resolved = yield* run(records)
    yield* closeApprovalTask(before.release.pending?.taskId ?? null, category)
    return resolved
  })

export const approveVersion = (id: string): UC<RecordVersion> =>
  resolveApproval(id, "done", (r) => r.approveVersion({ recordVersionId: id }))

export const rejectVersion = (id: string, reason?: string | null): UC<RecordVersion> =>
  resolveApproval(id, "cancelled", (r) => r.rejectVersion({ recordVersionId: id, reason }))

export const withdrawApproval = (id: string): UC<RecordVersion> =>
  resolveApproval(id, "cancelled", (r) => r.withdrawApproval({ recordVersionId: id }))

export const setVersionInfo = (
  input: {
    readonly id: string
    readonly attributedAuthor?: string | null
    readonly attributedApprover?: string | null
  } & ReleaseInput,
): UC<RecordVersion> =>
  Effect.flatMap(RecordService, (r) =>
    r.setVersionInfo({
      recordVersionId: input.id,
      name: input.name,
      note: input.note,
      effectiveDate: input.effectiveDate,
      attributedAuthor: input.attributedAuthor,
      attributedApprover: input.attributedApprover,
    }),
  )

export const importHistoricalVersion = (input: {
  readonly recordId: string
  readonly name: string
  readonly note?: string | null
  readonly effectiveDate: string
  readonly attributedAuthor?: string | null
  readonly attributedApprover?: string | null
}): UC<RecordVersion> => Effect.flatMap(RecordService, (r) => r.importHistoricalVersion(input))

export const discardDraft = (id: string): UC<RecordVersion> =>
  Effect.flatMap(RecordService, (i) => i.discardDraft({ recordVersionId: id }))

// Unlike every per-version sibling above, the whole-lineage archive/restore
// took no gate at all — fixed by resolving through `getRecord`, which already
// runs the full read gate (`assertConceptVisible` + `assertRecordReadable`,
// "THE ANNOTATION CHOKEPOINT" in RecordService.ts) before the actual mutation.
export const archiveRecord = (recordId: string): UC<unknown> =>
  Effect.flatMap(RecordService, (i) => i.getRecord(recordId)).pipe(
    Effect.flatMap((record) => ensureUnmanagedConcept(record.conceptId)),
    Effect.andThen(Effect.flatMap(RecordService, (i) => i.archiveRecord({ recordId }))),
  )

export const restoreRecord = (recordId: string): UC<unknown> =>
  Effect.flatMap(RecordService, (i) => i.getRecord(recordId)).pipe(
    Effect.flatMap((record) => ensureUnmanagedConcept(record.conceptId)),
    Effect.andThen(Effect.flatMap(RecordService, (i) => i.restoreRecord({ recordId }))),
  )

/** Relation-picker candidates: the head (latest published) of each record of a
 *  concept whose display label matches `query`. */
export const searchRecords = (conceptId: string, query?: string, limit = 20): UC<unknown> =>
  Effect.gen(function* () {
    const q = yield* QueryService
    const fieldsSvc = yield* FieldService
    const conceptsSvc = yield* ConceptService
    const rows = yield* q.findRecords({ conceptId, limit: 200 })
    const [defs, concept] = yield* Effect.all([
      fieldsSvc.listFields(conceptId),
      conceptsSvc.getById(conceptId),
    ])
    const titleId = titleFieldIdOf(concept.titleFieldId, defs)
    const out = rows.map((r) => ({
      recordId: r.recordId,
      recordVersionId: r.id,
      label: titleId && r.state[titleId] ? String(r.state[titleId]) : "(untitled)",
      versionSeq: r.versionSeq,
      versionStatus: r.versionStatus,
    }))
    const ql = query?.trim().toLowerCase()
    const filtered = ql ? out.filter((o) => o.label.toLowerCase().includes(ql)) : out
    return filtered.slice(0, limit)
  })

export const createRelation = (input: {
  readonly fieldId: string
  readonly fromId: string
  readonly toRecordId?: string
  readonly toVersionId?: string
  readonly toId?: string
  readonly properties?: Record<string, unknown>
}): UC<unknown> => Effect.flatMap(RelationService, (r) => r.create(input))

export const removeRelation = (relationId: string): UC<unknown> =>
  Effect.flatMap(RelationService, (r) => r.remove({ relationId }))

/** `owner` is a record or a Files widget's bucket — see UploadOwner. A bucket has
 *  no gate of its own to reach here: discovering its id at all requires already
 *  being able to see the owning dashboard, which is where the real access lives
 *  (mirrors `DashboardService`'s "no admin gate" precedent for create). */
export const uploadAttachment = (
  owner: UploadOwner,
  filename: string,
  mimeType: string | undefined,
  data: Uint8Array | ReadableStream<Uint8Array>,
): UC<Attachment> =>
  ("recordId" in owner ? assertSubjectWritable(owner.recordId) : Effect.void).pipe(
    Effect.andThen(
      Effect.flatMap(AttachmentService, (a) => a.upload({ owner, filename, mimeType, data })),
    ),
  )

export const listFiles = (filter: {
  readonly recordId?: string
  readonly recordVersionId?: string
  readonly bucketId?: string
  readonly conceptId?: string
  readonly includeArchived?: boolean
  readonly limit?: number
}): UC<ReadonlyArray<Attachment>> =>
  Effect.gen(function* () {
    // `recordId` is a lineage; `conceptId` is gated by resolving the concept for read.
    // A widget `bucketId` belongs to no record and has no gate of its own — see
    // `uploadAttachment`.
    if (filter.recordId) yield* assertSubjectReadable(filter.recordId)
    if (filter.conceptId) {
      const concepts = yield* ConceptService
      yield* concepts.getByIdForRead(filter.conceptId)
    }
    const attachments = yield* AttachmentService
    return yield* attachments.list(filter)
  })

/**
 * Move a record file into / out of / between file properties on its record.
 * Gated like an upload: anyone who may write the host record. Deliberately NOT
 * uploader-or-admin (unlike archive/delete): a move deletes nothing, is logged
 * and reversible — and any writer can already replace a single-file property's
 * value by uploading. A move INTO a single-file property archives the old value
 * the same way; moving the last file out of a required property is refused.
 */
export const moveFile = (id: string, fieldId: string | null): UC<Attachment> =>
  Effect.gen(function* () {
    const attachments = yield* AttachmentService
    const meta = yield* attachments.get(id)
    if (meta.recordId) yield* assertSubjectWritable(meta.recordId)
    return yield* attachments.move(id, fieldId)
  })

/** Reorder one file property's files on one record. Any member who may write the
 *  record — order is presentation, nothing is removed. */
export const reorderFieldFiles = (
  recordId: string,
  fieldId: string,
  ids: ReadonlyArray<string>,
): UC<ReadonlyArray<Attachment>> =>
  assertSubjectWritable(recordId).pipe(
    Effect.andThen(Effect.flatMap(AttachmentService, (a) => a.reorder(recordId, fieldId, ids))),
  )

/** A record file's mutations are gated on writing its record — anyone who may
 *  edit the record may archive, restore or delete its files and their versions
 *  (all logged, and delete is the second step after archive). Widget-bucket and
 *  staged files have no record; the RPC layer gates those uploader-or-admin. */
const withRecordWrite = <A, E, R>(
  id: string,
  run: (a: AttachmentService["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const attachments = yield* AttachmentService
    const meta = yield* attachments.get(id)
    if (meta.recordId) yield* assertSubjectWritable(meta.recordId)
    return yield* run(attachments)
  })

/** Reads of a file's versions need read access to its record. */
const withRecordRead = <A, E, R>(
  id: string,
  run: (a: AttachmentService["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const attachments = yield* AttachmentService
    const meta = yield* attachments.get(id)
    if (meta.recordId) yield* assertSubjectReadable(meta.recordId)
    return yield* run(attachments)
  })

export const archiveFile = (id: string): UC<Attachment> => withRecordWrite(id, (a) => a.archive(id))

export const restoreFile = (id: string): UC<Attachment> => withRecordWrite(id, (a) => a.restore(id))

export const deleteFile = (id: string): UC<Attachment> => withRecordWrite(id, (a) => a.purge(id))

// ── file versions (record files only) ─────────────────────────────────────────

export const addFileVersion = (
  id: string,
  input: AddVersionInput,
): UC<{ attachment: Attachment; version: AttachmentVersion }> =>
  withRecordWrite(id, (a) => a.addVersion(id, input))

export const listFileVersions = (id: string): UC<ReadonlyArray<AttachmentVersion>> =>
  withRecordRead(id, (a) => a.listVersions(id))

export const restoreFileVersionAsLatest = (
  id: string,
  n: number,
): UC<{ attachment: Attachment; version: AttachmentVersion }> =>
  withRecordWrite(id, (a) => a.restoreVersionAsLatest(id, n))

export const archiveFileVersion = (
  id: string,
  n: number,
): UC<{ attachment: Attachment; version: AttachmentVersion }> =>
  withRecordWrite(id, (a) => a.archiveVersion(id, n))

export const restoreFileVersion = (
  id: string,
  n: number,
): UC<{ attachment: Attachment; version: AttachmentVersion }> =>
  withRecordWrite(id, (a) => a.restoreVersion(id, n))

export const deleteFileVersion = (
  id: string,
  n: number,
): UC<{ attachment: Attachment; version: AttachmentVersion }> =>
  withRecordWrite(id, (a) => a.purgeVersion(id, n))

export const downloadFileVersion = (
  id: string,
  n: number,
): UC<{ attachment: Attachment; version: AttachmentVersion; body: ReadableStream<Uint8Array> }> =>
  withRecordRead(id, (a) => a.downloadVersion(id, n))

/** Purge every file in a widget bucket (widget/dashboard deletion). */
export const purgeBucket = (bucketId: string): UC<ReadonlyArray<Attachment>> =>
  Effect.flatMap(AttachmentService, (a) => a.purgeBucket(bucketId))

/** Re-stamp a bucket's sharing flag onto the files already in it (the widget's
 *  "Also list elsewhere" toggle — new uploads carry it, existing rows need this). */
export const setBucketShared = (bucketId: string, shared: boolean): UC<ReadonlyArray<Attachment>> =>
  Effect.flatMap(AttachmentService, (a) => a.setBucketShared(bucketId, shared))

// Mirrors `resolveFile` below: a file carries no concept column, so the read
// gate goes through its host record. `download` itself only enforces the
// private-bucket-uploader rule — it never had a concept/record check, which let
// a guessed attachment id return bytes for a record the caller cannot read.
export const downloadAttachment = (
  attachmentId: string,
): UC<{ attachment: Attachment; body: ReadableStream<Uint8Array> }> =>
  Effect.flatMap(AttachmentService, (a) => a.get(attachmentId)).pipe(
    Effect.flatMap((meta) => (meta.recordId ? assertSubjectReadable(meta.recordId) : Effect.void)),
    Effect.andThen(Effect.flatMap(AttachmentService, (a) => a.download(attachmentId))),
  )

// ── annotation layer: notes ────────────────────────────────────────────────────

export const listNotes = (subjectId: string, includeArchived = false): UC<ReadonlyArray<Note>> =>
  assertSubjectReadable(subjectId).pipe(
    Effect.andThen(
      Effect.flatMap(AnnotationService, (a) => a.listNotes(subjectId, { includeArchived })),
    ),
  )

export const createNote = (input: {
  readonly subjectId: string | null
  readonly body: string
  readonly customFields?: Record<string, unknown>
}): UC<Note> =>
  // Gate the SUBJECT, not just reads of it. Attaching a note to a record you cannot
  // read was possible: the write landed and the read of it was then refused, so the
  // author couldn't even see what they'd planted. A null subject is an org-level
  // note — it belongs to no record, but it needs `create` on `note` now (P8),
  // not an implicit pass.
  (input.subjectId === null
    ? assertAllowed("create", { type: "note" })
    : assertSubjectWritable(input.subjectId)
  ).pipe(Effect.andThen(Effect.flatMap(AnnotationService, (a) => a.createNote(input))))

export const updateNote = (input: {
  readonly id: string
  readonly expectedVersion: number
  readonly body?: string
  readonly customFields?: Record<string, unknown>
}): UC<Note> => Effect.flatMap(AnnotationService, (a) => a.updateNote(input))

export const archiveNote = (id: string, expectedVersion: number): UC<Note> =>
  Effect.flatMap(AnnotationService, (a) => a.archiveNote(id, expectedVersion))

export const restoreNote = (id: string, expectedVersion: number): UC<Note> =>
  Effect.flatMap(AnnotationService, (a) => a.restoreNote(id, expectedVersion))

export const deleteNote = (id: string): UC<Note> =>
  Effect.flatMap(AnnotationService, (a) => a.purgeNote(id))

// ── annotation layer: tasks ────────────────────────────────────────────────────

export const listTasks = (filter: ListTasksFilter = {}): UC<ReadonlyArray<Task>> =>
  Effect.gen(function* () {
    // Only the per-record panel names a lineage; the global "My tasks" view is not
    // subject-scoped, and its rows are already resolved through
    // `resolveTaskSubjects`, which degrades a restricted subject to "(unavailable)".
    // The global list itself needs `view` on `task` now (P8) — it used to have no
    // gate of any kind.
    if (filter.subjectId) yield* assertSubjectReadable(filter.subjectId)
    else yield* assertAllowed("view", { type: "task" })
    // A concept the caller may not read is NOT-FOUND, not an empty list — the
    // same answer every other read path gives for it.
    if (filter.conceptId) yield* (yield* ConceptService).getByIdForRead(filter.conceptId)
    const annotations = yield* AnnotationService
    return yield* annotations.listTasks(filter)
  })

/**
 * Batch-resolve task subjects (record ids) for display: each to its head
 * version (latest published, else newest — mirrors the Overview's click-through)
 * plus a label from the concept's first text field (record version state is keyed by
 * field id; the client lacks foreign field defs). A gone/dangling record degrades
 * to a null record version rather than failing the batch.
 */
export const resolveTaskSubjects = (subjectIds: ReadonlyArray<string>): UC<unknown> =>
  Effect.gen(function* () {
    const recordVersions = yield* RecordService
    const fieldsSvc = yield* FieldService
    const conceptsSvc = yield* ConceptService
    const fieldCache = new Map<string, ReadonlyArray<{ id: string; kind: string }>>()
    const titleCache = new Map<string, string | null>()

    const resolveOne = (subjectId: string) =>
      Effect.gen(function* () {
        const record = yield* recordVersions.getRecord(subjectId)
        const head =
          (yield* recordVersions.headOf(subjectId)) ??
          (yield* recordVersions.listVersions(subjectId)).at(-1) ??
          null
        if (!head)
          return {
            subjectId,
            recordVersionId: null,
            label: "(unavailable)",
            conceptId: record.conceptId,
          }
        let fields = fieldCache.get(head.conceptId)
        if (!fields) {
          fields = yield* fieldsSvc.listFields(head.conceptId)
          fieldCache.set(head.conceptId, fields)
        }
        let titleFieldId = titleCache.get(head.conceptId)
        if (titleFieldId === undefined) {
          titleFieldId = (yield* conceptsSvc.getById(head.conceptId)).titleFieldId
          titleCache.set(head.conceptId, titleFieldId)
        }
        const titleId = titleFieldIdOf(titleFieldId, fields)
        return {
          subjectId,
          recordVersionId: head.id,
          label: titleId && head.state[titleId] ? String(head.state[titleId]) : "(untitled)",
          conceptId: head.conceptId,
        }
      }).pipe(
        Effect.catch(() =>
          Effect.succeed({
            subjectId,
            recordVersionId: null,
            label: "(unavailable)",
            conceptId: null,
          }),
        ),
      )

    // Dedupe + cap: the page sends each task's subject once; 1000 bounds a
    // pathological caller (listTasks itself defaults to 500 rows).
    return yield* Effect.forEach([...new Set(subjectIds)].slice(0, 1000), resolveOne)
  })

/** Cap across every task-list concept (the page shows one person's open work). */
const TASK_RECORDS_LIMIT = 500

/**
 * Records shown in the caller's task list: for every concept with an enabled
 * `taskSource` that the caller can read, the live records assigned to them whose
 * status isn't a done value. Each concept's read goes through `findRecords`, so
 * record-level access and versioned head-only rows are the ordinary list read's.
 * A concept whose fields went missing is skipped, not an error for the page.
 */
export const listTaskRecords = (): UC<unknown> =>
  Effect.gen(function* () {
    yield* assertAllowed("view", { type: "task" })
    const { actor } = yield* OrgContext
    const concepts = (yield* (yield* ConceptService).list()).filter((c) => c.taskSource?.enabled)
    const query = yield* QueryService
    const fieldsSvc = yield* FieldService
    const out: Array<{
      recordId: string
      recordVersionId: string
      conceptId: string
      conceptName: string
      conceptIcon: string | null
      title: string
      status: string | null
      dueAt: string | null
    }> = []
    for (const concept of concepts) {
      const source = concept.taskSource
      if (!source || out.length >= TASK_RECORDS_LIMIT) continue
      const rows = yield* query
        .findRecords({
          conceptId: concept.id,
          where: { [source.assigneeFieldId]: actor },
          ...(source.statusFieldId
            ? { excluding: { fieldId: source.statusFieldId, values: source.closedValues } }
            : {}),
          limit: TASK_RECORDS_LIMIT - out.length,
        })
        .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<RecordVersion>)))
      if (rows.length === 0) continue
      const titleId = titleFieldIdOf(concept.titleFieldId, yield* fieldsSvc.listFields(concept.id))
      const text = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v))
      for (const row of rows)
        out.push({
          recordId: row.recordId,
          recordVersionId: row.id,
          conceptId: concept.id,
          conceptName: concept.name,
          conceptIcon: concept.icon,
          title: (titleId && text(row.state[titleId])) || "(untitled)",
          status: source.statusFieldId ? text(row.state[source.statusFieldId]) : null,
          dueAt: source.dueFieldId ? text(row.state[source.dueFieldId]) : null,
        })
    }
    return out
  })

/**
 * Batch-resolve the `@` mentions in one document to live labels and routes.
 *
 * The read gate IS the resolution: each kind is looked up through the engine
 * method that already carries its permission check, and a failure degrades that
 * one ref rather than the batch. Nothing here decides "may they?" separately —
 * that would be a second, driftable copy of the rule.
 *
 * `href: null` is the enforcement signal (see `MentionRef`): unreachable-for-you
 * and has-no-page are deliberately the same answer. `label: null` means "keep the
 * document's own label", so a restricted target is passed over silently instead of
 * being replaced by a sentinel that announces it.
 *
 * `person` is NOT resolved here — membership lives in the auth tier, which the
 * engine has no access to; `rpc.ts` overlays it. `page` is not resolved here
 * either: `GLOBAL_NAV` is a static client table with no permission dimension.
 */
export const resolveMentions = (
  refs: ReadonlyArray<{ readonly kind: string; readonly targetId: string }>,
): UC<unknown> =>
  Effect.gen(function* () {
    const recordVersions = yield* RecordService
    const fieldsSvc = yield* FieldService
    const conceptsSvc = yield* ConceptService
    const dashboardsSvc = yield* DashboardService
    const attachmentsSvc = yield* AttachmentService

    const fieldCache = new Map<string, ReadonlyArray<{ id: string; kind: string }>>()
    const titleCache = new Map<string, string | null>()
    const conceptCache = new Map<string, { name: string; icon: string | null }>()

    interface Resolved {
      readonly kind: string
      readonly targetId: string
      readonly href: string | null
      readonly label: string | null
      readonly subtitle: string | null
      readonly icon: string | null
    }

    const unresolved = (kind: string, targetId: string): Resolved => ({
      kind,
      targetId,
      href: null,
      label: null,
      subtitle: null,
      icon: null,
    })

    /** A record mention: lineage → head version → title, with the concept's own
     *  field mask applied to the LABEL, not just to state. */
    const resolveRecord = (targetId: string): UC<Resolved> =>
      Effect.gen(function* () {
        yield* recordVersions.getRecord(targetId) // the gate
        const head =
          (yield* recordVersions.headOf(targetId)) ??
          (yield* recordVersions.listVersions(targetId)).at(-1) ??
          null
        if (!head) return unresolved("record", targetId)

        let fields = fieldCache.get(head.conceptId)
        if (!fields) {
          fields = yield* fieldsSvc.listFields(head.conceptId)
          fieldCache.set(head.conceptId, fields)
        }
        let concept = conceptCache.get(head.conceptId)
        if (!concept) {
          // `getById`, not `getByIdForRead`: `getRecord` already gated the concept,
          // so the guarded variant would only repeat the query.
          const c = yield* conceptsSvc.getById(head.conceptId)
          concept = { name: c.name, icon: c.icon }
          conceptCache.set(head.conceptId, concept)
          if (!titleCache.has(head.conceptId)) titleCache.set(head.conceptId, c.titleFieldId)
        }
        const titleId = titleFieldIdOf(titleCache.get(head.conceptId) ?? null, fields)
        return {
          kind: "record",
          targetId,
          href: `/recordVersions/${head.id}`,
          label: titleId && head.state[titleId] ? String(head.state[titleId]) : "(untitled)",
          subtitle: concept.name,
          icon: concept.icon,
        }
      })

    /** A concept mention routes to `/c/<slug>` — which is the single RECORD of a
     *  single-record concept, not a concept page. Any other concept has no
     *  member-reachable page at all (the schema editor is admin-gated), so it
     *  resolves label-only and renders inert. */
    const resolveConcept = (targetId: string): UC<Resolved> =>
      Effect.gen(function* () {
        const c = yield* conceptsSvc.getByIdForRead(targetId) // the gate
        const reachable = c.singleRecord && c.archivedAt === null
        return {
          kind: "concept",
          targetId,
          href: reachable ? `/c/${c.slug}` : null,
          label: c.name,
          subtitle: null,
          icon: c.icon,
        }
      })

    /** Dashboards are already actor-scoped by the service (`owner_id IS NULL OR
     *  owner_id = actor`), so a personal dashboard simply isn't in the list for
     *  anyone else. Record-kind dashboards are per-concept TEMPLATES, not pages. */
    const resolveDashboard = (targetId: string): UC<Resolved> =>
      Effect.gen(function* () {
        const all = yield* dashboardsSvc.listAll()
        const d = all.find((x) => x.id === targetId)
        if (d?.kind !== "page") return unresolved("dashboard", targetId)
        return {
          kind: "dashboard",
          targetId,
          href: `/dashboards/${d.id}`,
          label: d.name,
          subtitle: d.ownerId ? "personal" : null,
          icon: d.icon,
        }
      })

    /** A file has no SPA route — its target is the inline-preview endpoint. It
     *  carries no concept column, so the read gate goes through its host lineage,
     *  exactly as `listFiles` does. A bucket file has no lineage to check. */
    const resolveFile = (targetId: string): UC<Resolved> =>
      Effect.gen(function* () {
        const a = yield* attachmentsSvc.get(targetId)
        if (a.recordId) yield* assertSubjectReadable(a.recordId)
        return {
          kind: "file",
          targetId,
          href: `/api/attachments/${a.id}/download?inline=1`,
          label: a.filename,
          subtitle: a.mimeType,
          icon: null,
        }
      })

    const resolveOne = (ref: {
      readonly kind: string
      readonly targetId: string
    }): UC<Resolved> => {
      const fallback: UC<Resolved> = Effect.succeed(unresolved(ref.kind, ref.targetId))
      const run =
        ref.kind === "record"
          ? resolveRecord(ref.targetId)
          : ref.kind === "concept"
            ? resolveConcept(ref.targetId)
            : ref.kind === "dashboard"
              ? resolveDashboard(ref.targetId)
              : ref.kind === "file"
                ? resolveFile(ref.targetId)
                : // `person` is overlaid by the handler; `page` is client-side; an
                  // unknown kind (a newer build's) passes through untouched.
                  fallback
      return run.pipe(Effect.catch(() => fallback))
    }

    // Deduped by (kind, targetId) — so the response is NOT positionally aligned
    // with the request, and callers join on those two. Capped to match the
    // extractor's per-document ceiling; this is a per-document render, not a page
    // of rows.
    const deduped = [
      ...new Map(refs.map((r) => [`${r.kind}\u0000${r.targetId}`, r])).values(),
    ].slice(0, MAX_MENTIONS_PER_DOC)
    return yield* Effect.forEach(deduped, resolveOne)
  })

/**
 * Everything that mentions one record, resolved for display.
 *
 * DROP, don't degrade. An unreadable source is omitted entirely rather than shown
 * as "(unavailable)" — the opposite of `resolveMentions`, and the asymmetry is
 * deliberate. An inline mention's label is already in prose the reader can see, so
 * there is nothing left to protect; a backlink would be NEW information, and a
 * placeholder row would confirm that a document they may not open references this
 * record. This follows the same rule the relation resolver uses for unreadable
 * targets. Do not reconcile the two.
 */
export const listBacklinks = (recordId: string): UC<unknown> =>
  Effect.gen(function* () {
    // Standing on a record you may not read must not reveal who points at it.
    yield* assertSubjectReadable(recordId)
    const mentionsSvc = yield* MentionService
    const recordVersions = yield* RecordService
    const fieldsSvc = yield* FieldService
    const conceptsSvc = yield* ConceptService
    const annotations = yield* AnnotationService

    const rows = yield* mentionsSvc.listBacklinks(recordId)

    const fieldCache = new Map<string, ReadonlyArray<{ id: string; kind: string; name: string }>>()
    const titleCache = new Map<string, string | null>()
    const nameCache = new Map<string, string>()

    const resolveRow = (row: (typeof rows)[number]) =>
      Effect.gen(function* () {
        if (row.source === "task") {
          const task = yield* annotations.getTask(row.fromAnnotationId!)
          // `getTask` is org-scoped only; a task hanging off a record the caller
          // may not read must not surface through this list.
          if (task.subjectId) yield* assertSubjectReadable(task.subjectId)
          return {
            source: "task" as const,
            // Tasks open in a modal and have no addressable URL yet.
            href: null,
            label: task.title,
            fieldName: null,
            conceptName: null,
          }
        }

        const conceptId = row.fromConceptId!
        // The gate: resolving the source lineage carries the concept check.
        yield* recordVersions.getRecord(row.fromRecordId!)
        const head = yield* recordVersions.get(row.fromVersionId!)

        let fields = fieldCache.get(conceptId)
        if (!fields) {
          fields = yield* fieldsSvc.listFields(conceptId)
          fieldCache.set(conceptId, fields)
        }
        let conceptName = nameCache.get(conceptId)
        if (conceptName === undefined) {
          const c = yield* conceptsSvc.getById(conceptId)
          conceptName = c.name
          nameCache.set(conceptId, c.name)
          if (!titleCache.has(conceptId)) titleCache.set(conceptId, c.titleFieldId)
        }

        const titleId = titleFieldIdOf(titleCache.get(conceptId) ?? null, fields)
        const field = row.fromFieldId ? fields.find((f) => f.id === row.fromFieldId) : undefined

        return {
          source: "record" as const,
          href: `/recordVersions/${head.id}`,
          label: titleId && head.state[titleId] ? String(head.state[titleId]) : "(untitled)",
          fieldName: field?.name ?? null,
          conceptName,
        }
      }).pipe(Effect.catch(() => Effect.succeed(null)))

    const resolved = yield* Effect.forEach(rows, resolveRow)
    return resolved.filter((r) => r !== null)
  })

/**
 * Records-only typeahead for the `@` menu, across every concept the caller may read.
 *
 * `searchRecords` is per-concept, and an `@` menu cannot fan that out — it would
 * be one round-trip per concept per keystroke. So this walks head rows org-wide.
 *
 * THE COST, stated plainly: this is `searchRecords`' algorithm widened from one
 * concept to all of them — head rows are fetched, then labels are matched in JS,
 * because the title field id differs per concept and so the predicate would need a
 * different column expression per concept. `SCAN_CAP` bounds the work per
 * keystroke; on a very large org the right record can fall outside it. The fix
 * when that day comes is to push the match into SQL as per-concept
 * `OR (concept_id = X AND state->>'<fid>' ILIKE $q)` clauses — still index-free,
 * but filtering in the database.
 */
const SCAN_CAP = 2000

export const searchMentionableRecords = (query: string, limit = 20): UC<unknown> =>
  Effect.gen(function* () {
    const q = query.trim().toLowerCase()
    // A bare `@` must not trigger the scan; the menu asks again once there's a term.
    if (q === "") return []

    const conceptsSvc = yield* ConceptService
    const fieldsSvc = yield* FieldService
    const queries = yield* QueryService
    // `list()` FILTERS rather than failing, so this is already the caller's
    // visible set — no separate permission pass to keep in step.
    const concepts = yield* conceptsSvc.list({})

    const out: Array<{
      kind: string
      targetId: string
      href: string
      label: string
      subtitle: string
      icon: string | null
    }> = []
    let scanned = 0

    for (const concept of concepts) {
      if (out.length >= limit || scanned >= SCAN_CAP) break
      const defs = yield* fieldsSvc.listFields(concept.id)
      const titleId = titleFieldIdOf(concept.titleFieldId, defs)
      if (!titleId) continue

      // `findRecords` is the head-only read (one row per lineage, newest
      // published) and carries the concept gate itself.
      const rows = yield* queries.findRecords({
        conceptId: concept.id,
        limit: SCAN_CAP - scanned,
      })
      scanned += rows.length
      for (const r of rows) {
        if (out.length >= limit) break
        const label = r.state[titleId]
        if (typeof label !== "string" || !label.toLowerCase().includes(q)) continue
        out.push({
          kind: "record",
          targetId: r.recordId,
          href: `/recordVersions/${r.id}`,
          label,
          subtitle: concept.name,
          icon: concept.icon,
        })
      }
    }
    return out
  })

export const createTask = (input: {
  readonly subjectId: string | null
  readonly title: string
  readonly description?: RichTextValue | null
  readonly statusId?: string | null
  readonly priorityId?: string | null
  readonly labelIds?: ReadonlyArray<string>
  readonly assignee?: string | null
  readonly dueAt?: string | null
  readonly customFields?: Record<string, unknown>
}): UC<Task> =>
  // Same gate as `createNote` — see there — but `create` on `task` for the null case.
  (input.subjectId === null
    ? assertAllowed("create", { type: "task" })
    : assertSubjectWritable(input.subjectId)
  ).pipe(Effect.andThen(Effect.flatMap(AnnotationService, (a) => a.createTask(input))))

export const updateTask = (input: {
  readonly id: string
  readonly expectedVersion: number
  readonly title?: string
  readonly description?: RichTextValue | null
  readonly priorityId?: string | null
  readonly labelIds?: ReadonlyArray<string>
  readonly dueAt?: string | null
  readonly customFields?: Record<string, unknown>
}): UC<Task> => Effect.flatMap(AnnotationService, (a) => a.updateTask(input))

export const setTaskStatus = (id: string, expectedVersion: number, statusId: string): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.setTaskStatus({ id, expectedVersion, statusId }))

export const assignTask = (
  id: string,
  expectedVersion: number,
  assignee: string | null,
): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.assignTask({ id, expectedVersion, assignee }))

export const snoozeTask = (id: string, expectedVersion: number, until: string | null): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.snoozeTask({ id, expectedVersion, until }))

export const setTaskBlocked = (
  id: string,
  expectedVersion: number,
  blocked: null | { readonly reason?: string | null; readonly taskId?: string | null },
): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.setTaskBlocked({ id, expectedVersion, blocked }))

export const archiveTask = (id: string, expectedVersion: number): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.archiveTask(id, expectedVersion))

export const restoreTask = (id: string, expectedVersion: number): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.restoreTask(id, expectedVersion))

export const deleteTask = (id: string): UC<Task> =>
  Effect.flatMap(AnnotationService, (a) => a.purgeTask(id))

/** Per-record activity (union of the lineage's events + its annotations' events).
 *  Field-edit events also get `previous` — the values the patch overwrote,
 *  reconstructed by folding the record version's own stream oldest-first. */
export const getActivity = (subjectId: string, limit = 100): UC<ReadonlyArray<FeedItem>> =>
  Effect.gen(function* () {
    const annotations = yield* AnnotationService
    const store = yield* EventStore
    yield* assertSubjectReadable(subjectId)
    const events = yield* annotations.readActivityForSubject(subjectId, { limit })
    // An amendment (`VersionAmended`) is a field edit too, so it gets the same
    // before/after treatment — and its patch must join the running fold, or a later
    // event's `previous` would report a value the amendment had already replaced.
    const edited = events.filter(
      (ev) =>
        ev.subjectKind === "recordVersion" &&
        (ev.payload._tag === "RecordVersionUpdated" || ev.payload._tag === "VersionAmended"),
    )
    const previousByEvent = new Map<number, Record<string, unknown>>()
    for (const recordVersionId of new Set(edited.map((ev) => ev.subjectId))) {
      const state: Record<string, unknown> = {}
      for (const ev of yield* store.readStream(recordVersionId)) {
        const p = ev.payload
        if (p._tag === "RecordVersionCreated") Object.assign(state, p.fields)
        else if (p._tag === "RecordVersionUpdated" || p._tag === "VersionAmended") {
          previousByEvent.set(
            ev.id,
            Object.fromEntries(Object.keys(p.patch).map((k) => [k, state[k] ?? null])),
          )
          Object.assign(state, p.patch)
        }
      }
    }
    return events.map((ev) => ({
      id: ev.id,
      occurredAt: ev.occurredAt,
      actor: ev.actor,
      via: ev.via,
      eventType: ev.eventType,
      subjectKind: ev.subjectKind,
      subjectId: ev.subjectId,
      payload: ev.payload,
      previous: previousByEvent.get(ev.id),
    }))
  })

// ── annotation layer: task statuses (admin) ─────────────────────────────────────

export const listTaskStatuses = (includeArchived = false): UC<ReadonlyArray<TaskStatus>> =>
  Effect.flatMap(TaskStatusService, (s) => s.list({ includeArchived }))

export const createTaskStatus = (input: {
  readonly name: string
  readonly category: TaskStatusCategory
  readonly color?: string | null
  readonly isDefault?: boolean
}): UC<TaskStatus> => Effect.flatMap(TaskStatusService, (s) => s.create(input))

export const updateTaskStatus = (input: {
  readonly id: string
  readonly name?: string
  readonly color?: string | null
  readonly category?: TaskStatusCategory
  readonly isDefault?: boolean
}): UC<TaskStatus> => Effect.flatMap(TaskStatusService, (s) => s.update(input))

export const archiveTaskStatus = (id: string): UC<TaskStatus> =>
  Effect.flatMap(TaskStatusService, (s) => s.archive(id))

export const restoreTaskStatus = (id: string): UC<TaskStatus> =>
  Effect.flatMap(TaskStatusService, (s) => s.restore(id))

export const reorderTaskStatuses = (
  orders: ReadonlyArray<{ readonly id: string; readonly position: number }>,
): UC<ReadonlyArray<TaskStatus>> => Effect.flatMap(TaskStatusService, (s) => s.reorder(orders))

// ── annotation layer: task priorities (admin) ────────────────────────────────────

export const listTaskPriorities = (includeArchived = false): UC<ReadonlyArray<TaskPriority>> =>
  Effect.flatMap(TaskPriorityService, (s) => s.list({ includeArchived }))

export const createTaskPriority = (input: {
  readonly name: string
  readonly color?: string | null
}): UC<TaskPriority> => Effect.flatMap(TaskPriorityService, (s) => s.create(input))

export const updateTaskPriority = (input: {
  readonly id: string
  readonly name?: string
  readonly color?: string | null
}): UC<TaskPriority> => Effect.flatMap(TaskPriorityService, (s) => s.update(input))

export const archiveTaskPriority = (id: string): UC<TaskPriority> =>
  Effect.flatMap(TaskPriorityService, (s) => s.archive(id))

export const restoreTaskPriority = (id: string): UC<TaskPriority> =>
  Effect.flatMap(TaskPriorityService, (s) => s.restore(id))

export const reorderTaskPriorities = (
  orders: ReadonlyArray<{ readonly id: string; readonly position: number }>,
): UC<ReadonlyArray<TaskPriority>> => Effect.flatMap(TaskPriorityService, (s) => s.reorder(orders))

// ── annotation layer: custom-field definitions (admin) ──────────────────────────

export const listAnnotationFields = (
  annotationType: AnnotationType,
  includeArchived = false,
): UC<ReadonlyArray<AnnotationField>> =>
  Effect.flatMap(AnnotationFieldService, (s) => s.list(annotationType, { includeArchived }))

export const addAnnotationField = (input: {
  readonly annotationType: AnnotationType
  readonly name: string
  readonly kind: FieldKind
  readonly config?: FieldConfig
  readonly icon?: string | null
}): UC<AnnotationField> => Effect.flatMap(AnnotationFieldService, (s) => s.add(input))

export const updateAnnotationField = (input: {
  readonly id: string
  readonly name?: string
  readonly config?: FieldConfig
  readonly icon?: string | null
}): UC<AnnotationField> => Effect.flatMap(AnnotationFieldService, (s) => s.update(input))

export const archiveAnnotationField = (id: string): UC<AnnotationField> =>
  Effect.flatMap(AnnotationFieldService, (s) => s.archive(id))

export const restoreAnnotationField = (id: string): UC<AnnotationField> =>
  Effect.flatMap(AnnotationFieldService, (s) => s.restore(id))

export const reorderAnnotationFields = (
  annotationType: AnnotationType,
  orders: ReadonlyArray<{ readonly id: string; readonly position: number }>,
): UC<ReadonlyArray<AnnotationField>> =>
  Effect.flatMap(AnnotationFieldService, (s) => s.reorder(annotationType, orders))

// ── automations (admin) ────────────────────────────────────────────────────────
// "when X, if Y, then Z". The service owns validation + the event trail; the
// RUNNER (server/automations.ts) owns matching and execution. `testAutomation` is
// the dry run — it evaluates and reports, writing nothing.

export const listAutomations = (includeArchived = false): UC<ReadonlyArray<Automation>> =>
  Effect.flatMap(AutomationService, (s) => s.list({ includeArchived }))

export const getAutomation = (id: string): UC<Automation> =>
  Effect.flatMap(AutomationService, (s) => s.getById(id))

export const createAutomation = (input: {
  readonly name: string
  readonly trigger: AutomationTrigger
  readonly conditions?: ReadonlyArray<SidebarCondition>
  readonly match?: ConditionMatch
  readonly actions: ReadonlyArray<AutomationAction>
  readonly enabled?: boolean
}): UC<Automation> =>
  Effect.gen(function* () {
    const automations = yield* AutomationService
    const roles = yield* AccessRoleService
    const created = yield* automations.create(input)
    // An automation is a governed ACTOR (see `actorScope`), so a fresh one has to be
    // GIVEN access — without a role it resolves an empty policy and every run fails.
    //
    // Which roles is the org's decision, not a hardcoded key: every `automation`-kind
    // role flagged auto-assign. Out of the box that is the managed "Full access" one,
    // matching what automations had before this model; an org that wants new
    // automations to start narrow moves the flag to a role of its own.
    yield* roles.ensureBuiltins
    const actorId = `${AUTOMATION_ACTOR_PREFIX}${created.id}`
    for (const role of yield* roles.autoAssignFor("automation")) {
      yield* roles.assign(role.id, actorId)
    }
    return created
  })

export const updateAutomation = (input: {
  readonly id: string
  readonly name?: string
  readonly trigger?: AutomationTrigger
  readonly conditions?: ReadonlyArray<SidebarCondition>
  readonly match?: ConditionMatch
  readonly actions?: ReadonlyArray<AutomationAction>
  readonly enabled?: boolean
}): UC<Automation> => Effect.flatMap(AutomationService, (s) => s.update(input))

export const archiveAutomation = (id: string): UC<Automation> =>
  Effect.flatMap(AutomationService, (s) => s.archive(id))

export const restoreAutomation = (id: string): UC<Automation> =>
  Effect.flatMap(AutomationService, (s) => s.restore(id))

export const deleteAutomation = (id: string): UC<{ readonly id: string }> =>
  Effect.gen(function* () {
    const automations = yield* AutomationService
    const roles = yield* AccessRoleService
    yield* automations.remove(id)
    // Drop EVERY role the actor holds, not just the auto-assigned one — an automation
    // that was narrowed to a custom role would otherwise leave that assignment behind.
    // The actor can never authenticate so a leftover row grants nothing, but they
    // accumulate forever and would show up in "who holds this role?" as a lie.
    const actorId = `${AUTOMATION_ACTOR_PREFIX}${id}`
    for (const role of yield* roles.rolesOf(actorId)) {
      yield* roles.unassign(role.id, actorId)
    }
    return { id }
  })

export const listAutomationRuns = (
  automationId: string,
  limit?: number,
): UC<ReadonlyArray<AutomationRun>> =>
  Effect.flatMap(AutomationService, (s) => s.listRuns(automationId, { limit }))

/** Dry run: what WOULD happen, having written nothing. */
export const testAutomation = (id: string, limit?: number) =>
  Effect.gen(function* () {
    const automations = yield* AutomationService
    const automation = yield* automations.getById(id)
    return yield* dryRun({ automation, limit })
  })

// ── roles ───────────────────────────────────────────────────────────────────

export const listRoles = (): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) => r.ensureBuiltins.pipe(Effect.andThen(r.list())))

export const rolesOfUser = (userId: string): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) => r.rolesOf(userId))

export const listRules = (roleId: string): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) => r.rulesOf(roleId))

/** Who holds a role — what the turn-off dialog counts before it takes the rules away. */
export const roleHolders = (roleId: string): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) =>
    r.actorsOf(roleId).pipe(Effect.map((actors) => ({ actors }))),
  )

/** Move every holder of one role onto another, before turning the first one off. */
export const reassignRoleHolders = (input: {
  readonly fromRoleId: string
  readonly toRoleId: string
}): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) =>
    r.reassignHolders(input.fromRoleId, input.toRoleId).pipe(Effect.map((moved) => ({ moved }))),
  )

export const createRole = (input: {
  readonly name: string
  readonly description?: string
  readonly kind?: "user" | "automation"
  readonly startFrom?: string
}): UC<unknown> => Effect.flatMap(AccessRoleService, (r) => r.create(input))

export const updateRole = (input: {
  readonly id: string
  readonly name?: string
  readonly description?: string | null
  readonly autoAssign?: boolean
  readonly active?: boolean
  readonly basedOn?: string | null
}): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    const updated = yield* roles.update(input)
    if (!updated)
      return yield* Effect.fail(
        new FieldValidationError({ message: "role not found", field: "id" }),
      )
    return updated
  })

export const deleteRole = (id: string): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    // THE FLOOR: refuse if this role is what keeps the org administrable. Checked
    // BEFORE the delete, and by simulating the result rather than trusting the
    // caller's own role — see `assertFloorHolds`.
    yield* assertFloorHolds(roles, { removingRoleId: id })
    const outcome = yield* roles.remove(id)
    if (outcome === "not-found")
      return yield* Effect.fail(
        new FieldValidationError({ message: "role not found", field: "id" }),
      )
    if (outcome === "builtin")
      return yield* Effect.fail(
        new FieldValidationError({
          message: "a managed role can't be deleted — turn it off instead",
          field: "id",
        }),
      )
    return { id }
  })

export const assignRole = (roleId: string, userId: string): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) => r.assign(roleId, userId)).pipe(
    Effect.map(() => ({ ok: true })),
  )

export const unassignRole = (roleId: string, userId: string): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    yield* assertFloorHolds(roles, { unassigning: { roleId, userId } })
    yield* roles.unassign(roleId, userId)
    return { ok: true }
  })

/** The member access page's drag-to-reorder — see `AccessRoleService.reorderHeld`. */
export const reorderMemberRoles = (userId: string, roleIds: ReadonlyArray<string>): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) => r.reorderHeld(userId, roleIds)).pipe(
    Effect.map(() => ({ ok: true })),
  )

/** Get-or-create the member's personal role — see `AccessRoleService.ensurePersonalRole`. */
export const ensurePersonalRole = (userId: string): UC<unknown> =>
  Effect.flatMap(AccessRoleService, (r) => r.ensurePersonalRole(userId))

export const addRule = (input: {
  readonly roleId: string
  readonly effect: "allow" | "deny"
  readonly actions: ReadonlyArray<AccessAction>
  readonly resourceType: AccessResourceType
  readonly resourceId?: string | null
  readonly conceptId?: string | null
  readonly condition?: AccessCondition | null
}): UC<unknown> => Effect.flatMap(AccessRoleService, (r) => r.addRule(input))

export const updateRule = (input: {
  readonly ruleId: string
  readonly effect: "allow" | "deny"
  readonly actions: ReadonlyArray<AccessAction>
  readonly resourceType: AccessResourceType
  readonly resourceId?: string | null
  readonly conceptId?: string | null
  readonly condition?: AccessCondition | null
}): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    const before = yield* roles.getRule(input.ruleId)
    if (!before)
      return yield* Effect.fail(
        new FieldValidationError({ message: "rule not found", field: "ruleId" }),
      )
    // THE FLOOR, on edits too. Stripping `configure` from the last rule that grants it
    // bricks the org exactly as deleting that rule would — and an editor that only
    // guarded deletion would leave the same door open one click to the left.
    const grantsConfigure = (
      actions: ReadonlyArray<string>,
      resourceType: string,
      resourceId: string | null,
    ) =>
      (actions.includes("configure") || actions.includes("*")) &&
      (resourceType === "org" || resourceId === null)
    const wasGranting =
      before.effect === "allow" &&
      grantsConfigure(before.actions, before.resourceType, before.resourceId)
    const stillGranting =
      input.effect === "allow" &&
      grantsConfigure(input.actions, input.resourceType, input.resourceId ?? null)
    if (wasGranting && !stillGranting)
      yield* assertFloorHolds(roles, { removingRuleId: input.ruleId })
    yield* roles.updateRule(input)
    return { id: input.ruleId }
  })

/**
 * What a permissions pane writes on Save — see `AccessRoleService.setRoleRules`.
 *
 * `org` used to be refused outright here ("org-level access can't be set from the
 * grid"), because a bulk replace could empty the configure set in one call and the
 * floor check did not run on this path. That refusal was a stand-in for the check,
 * not a policy: the Organisation pane now edits org-configure like any other answer,
 * so the real guard runs instead.
 */
export const setRoleRules = (input: {
  readonly roleId: string
  readonly groups: ReadonlyArray<{
    readonly resourceType: AccessResourceType
    readonly scopeBy?: "resource" | "concept"
    readonly entries: ReadonlyArray<{
      readonly resourceId: string | null
      readonly allow: ReadonlyArray<AccessAction>
      readonly deny: ReadonlyArray<AccessAction>
    }>
  }>
}): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    const org = input.groups.find((g) => g.resourceType === "org")
    if (org) {
      // Deny beats allow within a role, so an entry granting configure only counts
      // while nothing in the same entry takes it back.
      const stillGrantsConfigure = org.entries.some(
        (e) => e.allow.includes("configure") && !e.deny.includes("configure"),
      )
      yield* assertFloorHolds(roles, {
        replacingOrgRulesOn: { roleId: input.roleId, stillGrantsConfigure },
      })
    }
    yield* roles.setRoleRules(input)
    return { ok: true }
  })

export const removeRule = (ruleId: string): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    yield* assertFloorHolds(roles, { removingRuleId: ruleId })
    yield* roles.removeRule(ruleId)
    return { id: ruleId }
  })

/**
 * ── THE IRREDUCIBLE FLOOR ───────────────────────────────────────────────────
 *
 * Refuse any access change that would leave the org with NOBODY able to configure
 * it. Presets are fully editable by design, but an org nobody can administer is
 * bricked with no in-app recovery — the same reason member demotion already refuses
 * to remove the last owner.
 *
 * Implemented by asking "who holds configure?" and refusing when the change would
 * empty that set. Deliberately NOT "is the caller an owner": once presets are
 * editable, membership role no longer implies configure.
 *
 * Conservative by construction: it only blocks when the set would become EMPTY, so
 * it never gets in the way of ordinary edits.
 */
const assertFloorHolds = (
  roles: {
    readonly configureHolders: () => UC<ReadonlyArray<string>>
    readonly rolesOf: (actorId: string) => UC<ReadonlyArray<{ readonly id: string }>>
  },
  change:
    | { readonly removingRoleId: string }
    | { readonly removingRuleId: string }
    | { readonly unassigning: { readonly roleId: string; readonly userId: string } }
    /** A pane Save that rewrites this role's `org` rules wholesale — the shape
     *  `setRoleRules` sends. Nothing to remove by id: what matters is only whether
     *  configure survives the replacement. */
    | {
        readonly replacingOrgRulesOn: {
          readonly roleId: string
          readonly stillGrantsConfigure: boolean
        }
      },
): UC<void> =>
  Effect.gen(function* () {
    // A replacement that keeps configure cannot empty the set, whatever else it does —
    // and this is the common case (every Save of an unrelated pane), so it short-circuits
    // before the holder query rather than after it.
    if ("replacingOrgRulesOn" in change && change.replacingOrgRulesOn.stillGrantsConfigure) return
    const holders = yield* roles.configureHolders()
    // More than one holder ⇒ no single change can empty the set.
    if (holders.length > 1) return
    if (holders.length === 0) return // already floorless; don't block recovery attempts
    const last = holders[0]!
    if ("unassigning" in change) {
      if (change.unassigning.userId !== last) return
      // Does the last holder keep configure through some OTHER role?
      const held = yield* roles.rolesOf(last)
      const others = held.filter((r) => r.id !== change.unassigning.roleId)
      if (others.length > 0) return
      return yield* Effect.fail(
        new FieldValidationError({
          message: "this is the only member who can configure the org — assign someone else first",
          field: "userId",
        }),
      )
    }
    // Deleting a role, or removing a rule from one: refuse when it is the last
    // holder's only source of configure.
    const held = yield* roles.rolesOf(last)
    const roleId = "removingRoleId" in change ? change.removingRoleId : null
    if (roleId !== null && held.length === 1 && held[0]!.id === roleId)
      return yield* Effect.fail(
        new FieldValidationError({
          message: "this role is the only thing granting org configuration — it can't be removed",
          field: "id",
        }),
      )
    if ("removingRuleId" in change && held.length === 1)
      return yield* Effect.fail(
        new FieldValidationError({
          message:
            "this rule is the only thing granting org configuration — add another before removing it",
          field: "ruleId",
        }),
      )
    // Same test as `removingRuleId`, reached from the pane instead of the rule list:
    // the last holder is about to lose configure and this role is where they had it.
    if (
      "replacingOrgRulesOn" in change &&
      held.length === 1 &&
      held[0]!.id === change.replacingOrgRulesOn.roleId
    )
      return yield* Effect.fail(
        new FieldValidationError({
          message:
            "this role is the only thing granting org configuration — leave Configure allowed, or grant it elsewhere first",
          field: "groups",
        }),
      )
  })

/**
 * The human label for one rule/layer's tier — "Owner" for the synthetic Layer 0
 * rules (`roleId` is null only there, now that shares are gone), "Personal
 * overrides" for the fixed Layer 1 precedence, or the role's own name otherwise.
 * Shared by `effectiveAccess` and `explainAccess` so the two reports never
 * disagree about what a tier is called.
 */
const layerLabel = (
  roleId: string | null,
  precedence: number,
  nameById: ReadonlyMap<string, string>,
): string => {
  if (roleId === null) return "Owner"
  if (precedence === 0) return "Personal overrides"
  return nameById.get(roleId) ?? "a role"
}

/**
 * `layerLabel` for a whole TIER instead of one rule — `explainAccess`'s layers
 * carry `roleIds` (plural) because a precedence can hold more than one role's
 * rules (see `ExplainLayer`'s doc: per-person order isn't wired until P5, so
 * every role sits at its default position today). Folds each id through the same
 * naming rule and joins the distinct results, so a collided tier reads
 * "Admin + Member" instead of silently naming only one of them.
 */
const tierLabel = (
  roleIds: ReadonlyArray<string | null>,
  precedence: number,
  nameById: ReadonlyMap<string, string>,
): string => [...new Set(roleIds.map((id) => layerLabel(id, precedence, nameById)))].join(" + ")

/**
 * The effective-access report: what this member can do, and what grants it.
 *
 * The self-serve half matters — a member who cannot see something answers "why?"
 * themselves instead of filing a ticket. The RPC gate allows asking about yourself
 * unconditionally and requires `configure` for anyone else.
 *
 * `isOwner` comes from the caller (a membership-tier fact this use-case cannot see
 * itself — `PolicyService.resolve` only reads `access_rules`) and, when true,
 * prepends the Layer 0 floor exactly as `sessionScope` would for a live request —
 * otherwise an owner's OWN report would omit the two rules that are the entire
 * reason they can reach the role editor at all.
 */
export const effectiveAccess = (userId: string, isOwner: boolean): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    const policies = yield* PolicyService
    const scope = yield* OrgContext
    const held = yield* roles.rolesOf(userId)
    const resolved = yield* policies.resolve(scope.orgId, userId)
    const rules = isOwner ? [...layer0Rules(userId), ...resolved.rules] : resolved.rules
    const nameById = new Map(held.map((r) => [r.id, r.name]))
    return {
      userId,
      roles: held,
      rules: rules.map((r) => ({
        id: r.id,
        viaRoleId: r.roleId,
        viaRoleName: r.roleId ? (nameById.get(r.roleId) ?? null) : null,
        precedence: r.precedence ?? 0,
        layerLabel: layerLabel(r.roleId, r.precedence ?? 0, nameById),
        effect: r.effect,
        actions: r.actions,
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        condition: r.condition,
      })),
    }
  })

/**
 * Mirrors the fallback each real gate uses for one resource type, so the explain
 * tool's outcome matches what actually happens rather than guessing `false`
 * everywhere.
 *
 * Everything with a real gate falls back CLOSED — an explicit rule is what grants
 * it, not silence. The open branch below therefore survives only for the
 * combinations nothing decides at all (`member`/`role`/`org` outside `configure`),
 * where "open" is the honest report rather than a claim that something denied it.
 */
const ALWAYS_CLOSED_RESOURCES: ReadonlySet<AccessResourceType> = new Set([
  "concept",
  "record",
  "dashboard",
  "view",
  // `task` and `note` go through `assertAllowed`, not `requireAction` — and
  // `assertAllowed` is `false` unconditionally. Leaving them on the open branch made
  // this report "allowed by fallback" for `task`/`view`, `task`/`create` and
  // `note`/`create`, the three surfaces that gate closed.
  "task",
  "note",
  // `automation` joined the list when `AutomationService.allowed` stopped falling
  // back to `true`. It was the one gate in the app where silence granted, and this
  // explainer had to be told so; now there is nothing to except.
  "automation",
])
/**
 * (Automation WRITES remain separately hard-gated on org `configure` at the request
 * boundary, which no automation rule can widen. This function reports the RULE
 * decision; a caller passing it can still be refused by that gate.)
 */
const defaultFallbackFor = (resourceType: AccessResourceType, action: AccessAction): boolean =>
  !ALWAYS_CLOSED_RESOURCES.has(resourceType) && action !== "configure" && action !== "delete"

/**
 * "Why can/can't this member do THIS ONE THING?" — `explainDecision`'s report,
 * with role names and the Owner/Personal-overrides labels filled in. Same
 * Layer-0-if-owner treatment as `effectiveAccess`, for the same reason.
 */
export const explainAccess = (
  userId: string,
  isOwner: boolean,
  resourceType: AccessResourceType,
  resourceId: string | null,
  conceptId: string | null,
  action: AccessAction,
): UC<unknown> =>
  Effect.gen(function* () {
    const roles = yield* AccessRoleService
    const policies = yield* PolicyService
    const scope = yield* OrgContext
    const held = yield* roles.rolesOf(userId)
    const resolved = yield* policies.resolve(scope.orgId, userId)
    const policy = isOwner
      ? { ...resolved, rules: [...layer0Rules(userId), ...resolved.rules] }
      : resolved
    const nameById = new Map(held.map((r) => [r.id, r.name]))
    const resource: AccessResource = {
      type: resourceType,
      ...(resourceId !== null ? { id: resourceId } : {}),
      ...(conceptId !== null ? { conceptId } : {}),
    }
    const fallback = defaultFallbackFor(resourceType, action)
    const result = explainDecision(policy, action, resource, fallback, { unconditionalOnly: true })
    return {
      userId,
      action,
      resourceType,
      resourceId,
      outcome: result.outcome,
      unrestricted: result.unrestricted,
      decidedByFallback: result.decidedByFallback,
      fallback,
      layers: result.layers.map((l) => ({
        precedence: l.precedence,
        roleIds: l.roleIds,
        label: tierLabel(l.roleIds, l.precedence, nameById),
        ruleIds: l.ruleIds,
        verdict: l.verdict,
        decided: l.decided,
      })),
    }
  })
