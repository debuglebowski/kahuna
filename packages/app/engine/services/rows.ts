import { isRichText } from "../domain/richtext"
import type {
  AnnotationField,
  AnnotationType,
  Attachment,
  AttachmentVersion,
  Automation,
  AutomationAction,
  AutomationPausedReason,
  AutomationRun,
  AutomationRunDetail,
  AutomationRunStatus,
  AutomationTrigger,
  Concept,
  ConditionMatch,
  Dashboard,
  DashboardBody,
  DashboardNode,
  DashboardWidget,
  EngineEvent,
  EventPayload,
  Field,
  FieldConfig,
  FieldKind,
  KmRecord,
  Label,
  MemberDeactivation,
  Note,
  RecordGraphConfig,
  RecordState,
  RecordVersion,
  RecordViewLayout,
  RecordViewPrefs,
  RecordViewPrefsBody,
  RecordViewTile,
  Relation,
  SidebarCondition,
  SidebarView,
  SidebarViewBody,
  SubjectKind,
  Task,
  TaskPriority,
  TaskSource,
  TaskStatus,
  TaskStatusCategory,
  VersionStatus,
} from "../domain/types"
import { EMPTY_RELEASE, type VersionRelease } from "../domain/types"

/** Raw DB row shapes (snake_case, as returned by `SELECT *`). */
export interface ConceptRow {
  readonly id: string
  readonly org_id: string
  readonly slug: string
  readonly name: string
  readonly plural_name: string | null
  readonly description: string | null
  readonly icon: string | null
  readonly color: string | null
  readonly managed_by: string | null
  readonly static_label_ids: unknown
  readonly default_label_ids: unknown
  readonly versioning_enabled: boolean
  readonly edit_reach: string | null
  readonly approval_policy: string | null
  readonly single_record: boolean
  /** Org-wide default record version-detail layout (`{ tiles }`); null = built-in preset. */
  readonly record_view: unknown
  /** Field id used as the record version display label; null = first-text-field fallback. */
  readonly title_field_id: string | null
  /** `{ enabled, assigneeFieldId, statusFieldId, closedValues, dueFieldId }`; null = unconfigured. */
  readonly task_source: unknown
  readonly created_at: Date
  readonly archived_at: Date | null
  /** Present only when ConceptService.list is called withCounts. */
  readonly item_count?: number | string
}
export interface RecordRow {
  readonly id: string
  readonly org_id: string
  readonly concept_id: string
  readonly archived_at: Date | null
  readonly created_at: Date
}
export interface LabelRow {
  readonly id: string
  readonly org_id: string
  readonly name: string
  readonly color: string | null
  readonly is_primary: boolean
  readonly created_at: Date
  readonly archived_at: Date | null
}
export interface FieldRow {
  readonly id: string
  readonly org_id: string
  readonly concept_id: string
  readonly name: string
  readonly kind: string
  readonly formula: string | null
  readonly config: unknown
  readonly managed_by: string | null
  readonly icon: string | null
  readonly position: number | string
  readonly archived_at: Date | null
}
export interface RecordVersionRow {
  readonly id: string
  readonly org_id: string
  readonly concept_id: string
  readonly record_id: string
  readonly state: RecordState
  readonly version: number | string
  readonly version_status: string
  readonly version_seq: number | string
  readonly published_at: Date | null
  readonly release: unknown
  readonly created_at: Date
  readonly archived_at: Date | null
}
export interface RelationRow {
  readonly id: string
  readonly org_id: string
  readonly field_id: string
  readonly from_id: string
  readonly to_record_id: string
  readonly to_version_id: string | null
  readonly to_id: string
  readonly properties: Record<string, unknown>
  readonly created_at: Date
  readonly archived_at: Date | null
}
export interface EventRow {
  readonly id: number | string
  readonly org_id: string
  readonly occurred_at: Date
  readonly actor: string | null
  readonly via: string | null
  readonly subject_kind: string
  readonly subject_id: string
  readonly event_type: string
  readonly payload: EventPayload
}

const toFieldConfig = (raw: unknown): FieldConfig =>
  raw && typeof raw === "object" ? (raw as FieldConfig) : {}

/** Coerce a jsonb column into a string-id array (defensive against null/garbage). */
const toIdArray = (raw: unknown): ReadonlyArray<string> =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []

/** Widget types this server build knows about. Unknown types are dropped on read
 *  so a newer client's widget can't corrupt an older server's view of the body. */
const KNOWN_WIDGETS = new Set([
  "metric",
  "list",
  "breakdown",
  "attention",
  "trend",
  "activity",
  "analytics",
  "tasks",
  "members",
  "welcome",
  "goal",
  "shortcuts",
  "note",
  "kanban",
  "calendar",
  "gantt",
  "files",
  "document",
  "record-details",
  "record-connections",
  "record-graph",
  "record-labels",
  "record-versions",
  "record-notes",
  "record-tasks",
  "record-activity",
  "record-mentions",
])

/** Coerce a jsonb body into a well-formed dashboard body (defensive against
 *  garbage / drift). The body is an opaque document resolved client-side: an
 *  auto-layout tree (`direction` + `children`), or a LEGACY flat `widgets` list.
 *  The tree passes through; legacy widgets are kept by known `type`. */
const toDashboardBody = (raw: unknown): DashboardBody => {
  if (!raw || typeof raw !== "object") return { widgets: [] }
  const r = raw as {
    direction?: unknown
    children?: unknown
    widgets?: unknown
    cols?: unknown
    rowHeight?: unknown
  }
  const direction = r.direction === "row" || r.direction === "col" ? r.direction : undefined
  const children = Array.isArray(r.children)
    ? (r.children as ReadonlyArray<DashboardNode>)
    : undefined
  const widgets = Array.isArray(r.widgets)
    ? r.widgets.filter(
        (x): x is DashboardWidget =>
          !!x && typeof x === "object" && KNOWN_WIDGETS.has((x as { type?: string }).type ?? ""),
      )
    : undefined
  return {
    ...(direction ? { direction } : {}),
    ...(children ? { children } : {}),
    // A tree (children present) carries no widgets list; otherwise default to [].
    ...(children ? {} : { widgets: widgets ?? [] }),
    ...(typeof r.cols === "number" ? { cols: r.cols } : {}),
    ...(typeof r.rowHeight === "number" ? { rowHeight: r.rowHeight } : {}),
  }
}

export const toConcept = (r: ConceptRow): Concept => ({
  id: r.id,
  orgId: r.org_id,
  slug: r.slug,
  name: r.name,
  pluralName: r.plural_name,
  description: r.description,
  icon: r.icon,
  color: r.color,
  managedBy: r.managed_by,
  staticLabelIds: toIdArray(r.static_label_ids),
  defaultLabelIds: toIdArray(r.default_label_ids),
  versioningEnabled: r.versioning_enabled ?? false,
  // Exhaustive coercion (not a cast): a legacy/unknown value reads as the safe
  // default, which is the historical freeze.
  editReach: r.edit_reach === "any" ? "any" : "draft",
  // Exhaustive coercion again; unknown reads as no approval (the pre-feature behaviour).
  approvalPolicy: r.approval_policy === "all" ? "all" : "none",
  singleRecord: r.single_record ?? false,
  // Same exhaustive-coercion rule as `editReach` above, but the OPPOSITE polarity:
  recordView: toInstanceViewLayout(r.record_view),
  titleFieldId: r.title_field_id,
  taskSource: toTaskSource(r.task_source),
  createdAt: r.created_at,
  archivedAt: r.archived_at,
  ...(r.item_count == null ? {} : { recordCount: Number(r.item_count) }),
})

export const toRecord = (r: RecordRow): KmRecord => ({
  id: r.id,
  orgId: r.org_id,
  conceptId: r.concept_id,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
})

export const toLabel = (r: LabelRow): Label => ({
  id: r.id,
  orgId: r.org_id,
  name: r.name,
  color: r.color,
  primary: r.is_primary,
  createdAt: r.created_at,
  archivedAt: r.archived_at,
})

export const toField = (r: FieldRow): Field => ({
  id: r.id,
  orgId: r.org_id,
  conceptId: r.concept_id,
  name: r.name,
  kind: r.kind as FieldKind,
  formula: r.formula,
  config: toFieldConfig(r.config),
  managedBy: r.managed_by,
  icon: r.icon,
  position: Number(r.position),
  archivedAt: r.archived_at,
})

export const toRecordVersion = (r: RecordVersionRow): RecordVersion => ({
  id: r.id,
  orgId: r.org_id,
  conceptId: r.concept_id,
  recordId: r.record_id,
  state: r.state ?? {},
  version: Number(r.version),
  versionStatus: (r.version_status ?? "published") as VersionStatus,
  versionSeq: Number(r.version_seq ?? 1),
  publishedAt: r.published_at,
  release: toRelease(r.release),
  createdAt: r.created_at,
  archivedAt: r.archived_at,
})

const str = (v: unknown): string | null => (typeof v === "string" ? v : null)

/** Coerce the `release` jsonb projection (legacy rows hold `{}`) into a full
 *  `VersionRelease` — every key defaulted, so readers never see `undefined`. */
export const toRelease = (raw: unknown): VersionRelease => {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const p = r.pending as Record<string, unknown> | null | undefined
  const rej = r.lastRejection as Record<string, unknown> | null | undefined
  return {
    ...EMPTY_RELEASE,
    name: str(r.name),
    note: str(r.note),
    effectiveDate: str(r.effectiveDate),
    publishedBy: str(r.publishedBy),
    approvedBy: str(r.approvedBy),
    approvedAt: str(r.approvedAt),
    attributedAuthor: str(r.attributedAuthor),
    attributedApprover: str(r.attributedApprover),
    historical: r.historical === true,
    pending:
      p && typeof p === "object" && typeof p.approverId === "string"
        ? {
            approverId: p.approverId,
            requestedBy: str(p.requestedBy),
            requestedAt: str(p.requestedAt) ?? "",
            name: str(p.name),
            note: str(p.note),
            effectiveDate: str(p.effectiveDate),
            taskId: str(p.taskId),
          }
        : null,
    lastRejection:
      rej && typeof rej === "object" && typeof rej.at === "string"
        ? { by: str(rej.by), at: rej.at, reason: str(rej.reason) }
        : null,
  }
}

export const toRelation = (r: RelationRow): Relation => ({
  id: r.id,
  orgId: r.org_id,
  fieldId: r.field_id,
  fromId: r.from_id,
  toRecordId: r.to_record_id,
  toVersionId: r.to_version_id,
  toId: r.to_id,
  properties: r.properties ?? {},
  createdAt: r.created_at,
  archivedAt: r.archived_at,
})

export interface AttachmentRow {
  readonly id: string
  readonly org_id: string
  /** null ⇔ `bucket_id` is set (DB CHECK `attachments_one_owner`). */
  readonly record_id: string | null
  readonly bucket_id: string | null
  readonly bucket_shared: boolean
  readonly field_id: string | null
  readonly position: number | string
  readonly staged_until: Date | null
  readonly filename: string
  readonly created_by: string | null
  readonly created_at: Date
  readonly archived_at: Date | null
  // From the latest version (see attachmentSql.ts — every read joins it).
  readonly version: number | string
  readonly version_count: number | string
  readonly version_created_at: Date
  readonly version_created_by: string | null
  readonly content_ref: string
  readonly mime_type: string | null
  readonly size_bytes: number | string | null
}

export const toAttachment = (r: AttachmentRow): Attachment => ({
  id: r.id,
  orgId: r.org_id,
  recordId: r.record_id,
  bucketId: r.bucket_id,
  bucketShared: r.bucket_shared,
  fieldId: r.field_id,
  position: Number(r.position),
  stagedUntil: r.staged_until,
  filename: r.filename,
  contentRef: r.content_ref,
  mimeType: r.mime_type,
  sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
  createdBy: r.created_by,
  createdAt: r.created_at,
  archivedAt: r.archived_at,
  version: Number(r.version),
  versionCount: Number(r.version_count),
  versionCreatedAt: r.version_created_at,
  versionCreatedBy: r.version_created_by,
})

export interface AttachmentVersionRow {
  readonly id: string
  readonly attachment_id: string
  readonly n: number | string
  readonly content_ref: string
  readonly filename: string
  readonly mime_type: string | null
  readonly size_bytes: number | string | null
  readonly note: string | null
  readonly restored_from: number | string | null
  readonly created_by: string | null
  readonly created_at: Date
  readonly archived_at: Date | null
  readonly archived_by: string | null
  readonly purged_at: Date | null
  readonly purged_by: string | null
}

export const toAttachmentVersion = (r: AttachmentVersionRow): AttachmentVersion => ({
  id: r.id,
  attachmentId: r.attachment_id,
  n: Number(r.n),
  contentRef: r.content_ref,
  filename: r.filename,
  mimeType: r.mime_type,
  sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
  note: r.note,
  restoredFrom: r.restored_from == null ? null : Number(r.restored_from),
  createdBy: r.created_by,
  createdAt: r.created_at,
  archivedAt: r.archived_at,
  archivedBy: r.archived_by,
  purgedAt: r.purged_at,
  purgedBy: r.purged_by,
})

export interface SidebarViewRow {
  readonly id: string
  readonly org_id: string
  readonly owner_id: string | null
  readonly name: string
  readonly icon: string | null
  readonly position: number | string
  readonly hidden: boolean
  readonly body: unknown
  readonly created_at: Date
  readonly updated_at: Date
}

/** Coerce a jsonb body into a well-formed view body (defensive against garbage). */
const toViewBody = (raw: unknown): SidebarViewBody =>
  raw && typeof raw === "object" && Array.isArray((raw as { sections?: unknown }).sections)
    ? (raw as SidebarViewBody)
    : { sections: [] }

export const toSidebarView = (r: SidebarViewRow): SidebarView => ({
  id: r.id,
  orgId: r.org_id,
  ownerId: r.owner_id,
  name: r.name,
  icon: r.icon,
  position: Number(r.position),
  hidden: r.hidden,
  body: toViewBody(r.body),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export interface DashboardRow {
  readonly id: string
  readonly org_id: string
  readonly owner_id: string | null
  readonly name: string
  readonly icon: string | null
  readonly position: number | string
  readonly hidden: boolean
  readonly kind: string
  readonly concept_id: string | null
  readonly body: unknown
  readonly created_at: Date
  readonly updated_at: Date
}

export const toDashboard = (r: DashboardRow): Dashboard => ({
  id: r.id,
  orgId: r.org_id,
  ownerId: r.owner_id,
  name: r.name,
  icon: r.icon,
  position: Number(r.position),
  hidden: r.hidden,
  kind: r.kind === "record" ? "record" : "page",
  conceptId: r.concept_id,
  body: toDashboardBody(r.body),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export interface RecordViewPrefsRow {
  readonly id: string
  readonly org_id: string
  readonly user_id: string
  readonly body: unknown
  readonly created_at: Date
  readonly updated_at: Date
}

const EMPTY_VIEW_PREFS: RecordViewPrefsBody = {
  defaultView: null,
  byConcept: {},
  customByConcept: {},
}

const toInstanceViewTile = (v: unknown): RecordViewTile | null => {
  if (!v || typeof v !== "object") return null
  const t = v as Record<string, unknown>
  const nums = [t.x, t.y, t.w, t.h]
  if (
    typeof t.id !== "string" ||
    !Array.isArray(t.contents) ||
    nums.some((n) => typeof n !== "number" || !Number.isFinite(n))
  )
    return null
  return {
    id: t.id,
    contents: t.contents.filter((c): c is string => typeof c === "string"),
    x: t.x as number,
    y: t.y as number,
    w: t.w as number,
    h: t.h as number,
  }
}

/** Coerce a stored task source; anything malformed reads as unconfigured. */
export const toTaskSource = (v: unknown): TaskSource | null => {
  if (!v || typeof v !== "object") return null
  const o = v as Record<string, unknown>
  if (typeof o.assigneeFieldId !== "string") return null
  const str = (x: unknown) => (typeof x === "string" ? x : null)
  return {
    enabled: o.enabled === true,
    assigneeFieldId: o.assigneeFieldId,
    statusFieldId: str(o.statusFieldId),
    closedValues: toIdArray(o.closedValues),
    dueFieldId: str(o.dueFieldId),
  }
}

const toInstanceViewLayout = (v: unknown): RecordViewLayout | null => {
  if (!v || typeof v !== "object") return null
  const tiles = (v as { tiles?: unknown }).tiles
  if (!Array.isArray(tiles)) return null
  return { tiles: tiles.map(toInstanceViewTile).filter((t): t is RecordViewTile => t !== null) }
}

const toInstanceGraphConfig = (v: unknown): RecordGraphConfig | null => {
  if (!v || typeof v !== "object") return null
  const c = v as Record<string, unknown>
  if (typeof c.depth !== "number" || !Number.isFinite(c.depth) || typeof c.layout !== "string")
    return null
  return {
    fieldIds: Array.isArray(c.fieldIds)
      ? c.fieldIds.filter((f): f is string => typeof f === "string")
      : null,
    depth: c.depth,
    layout: c.layout,
  }
}

/** Coerce a jsonb body into well-formed view prefs (defensive against drift):
 *  non-string override values and malformed tiles/configs are dropped, missing
 *  sections read as empty. */
const toInstanceViewPrefsBody = (raw: unknown): RecordViewPrefsBody => {
  if (!raw || typeof raw !== "object") return EMPTY_VIEW_PREFS
  const r = raw as {
    defaultView?: unknown
    byConcept?: unknown
    customByConcept?: unknown
    graphByConcept?: unknown
  }
  const by = r.byConcept && typeof r.byConcept === "object" ? r.byConcept : {}
  const custom = r.customByConcept && typeof r.customByConcept === "object" ? r.customByConcept : {}
  const graph = r.graphByConcept && typeof r.graphByConcept === "object" ? r.graphByConcept : {}
  return {
    defaultView: typeof r.defaultView === "string" ? r.defaultView : null,
    byConcept: Object.fromEntries(
      Object.entries(by).filter((e): e is [string, string] => typeof e[1] === "string"),
    ),
    customByConcept: Object.fromEntries(
      Object.entries(custom)
        .map(([k, v]) => [k, toInstanceViewLayout(v)] as const)
        .filter((e): e is [string, RecordViewLayout] => e[1] !== null),
    ),
    graphByConcept: Object.fromEntries(
      Object.entries(graph)
        .map(([k, v]) => [k, toInstanceGraphConfig(v)] as const)
        .filter((e): e is [string, RecordGraphConfig] => e[1] !== null),
    ),
  }
}

export const toRecordViewPrefs = (r: RecordViewPrefsRow): RecordViewPrefs => ({
  userId: r.user_id,
  body: toInstanceViewPrefsBody(r.body),
})

export interface MemberDeactivationRow {
  readonly org_id: string
  readonly user_id: string
  readonly deactivated_at: Date
}

export const toMemberDeactivation = (r: MemberDeactivationRow): MemberDeactivation => ({
  userId: r.user_id,
  deactivatedAt: r.deactivated_at,
})

export const toEvent = (r: EventRow): EngineEvent => ({
  id: Number(r.id),
  orgId: r.org_id,
  occurredAt: r.occurred_at,
  actor: r.actor,
  via: r.via ?? null,
  subjectKind: r.subject_kind as SubjectKind,
  subjectId: r.subject_id,
  eventType: r.event_type,
  payload: r.payload,
})

// ── annotation layer (notes / tasks / statuses / custom-field defs) ──────────

/** Coerce a jsonb custom-fields column into a plain record (defensive vs null). */
const toCustomFields = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

/** One `annotations` row — a polymorphic note|task before mapping to its variant. */
export interface AnnotationRow {
  readonly id: string
  readonly org_id: string
  readonly type: string
  readonly subject_id: string | null
  readonly subject_kind: string | null
  readonly body: string | null
  readonly title: string | null
  readonly status_id: string | null
  readonly assignee: string | null
  readonly due_at: Date | null
  readonly description: unknown
  readonly priority_id: string | null
  readonly label_ids: unknown
  readonly snoozed_until: Date | null
  readonly blocked_at: Date | null
  readonly blocked_reason: string | null
  readonly blocked_by_task_id: string | null
  readonly completed_at: Date | null
  readonly created_by: string | null
  readonly custom_fields: unknown
  readonly version: number | string
  readonly created_at: Date
  readonly updated_at: Date
  readonly archived_at: Date | null
}

export const toNote = (r: AnnotationRow): Note => ({
  id: r.id,
  orgId: r.org_id,
  subjectId: r.subject_id,
  body: r.body ?? "",
  createdBy: r.created_by,
  customFields: toCustomFields(r.custom_fields),
  version: Number(r.version),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  archivedAt: r.archived_at,
})

/** Coerce a jsonb label-ids column into a string array (defensive vs null). */
const toLabelIds = (raw: unknown): ReadonlyArray<string> =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : []

export const toTask = (r: AnnotationRow): Task => ({
  id: r.id,
  orgId: r.org_id,
  subjectId: r.subject_id,
  title: r.title ?? "",
  description: isRichText(r.description) ? r.description : null,
  statusId: r.status_id,
  priorityId: r.priority_id,
  labelIds: toLabelIds(r.label_ids),
  assignee: r.assignee,
  dueAt: r.due_at ? r.due_at.toISOString() : null,
  snoozedUntil: r.snoozed_until ? r.snoozed_until.toISOString() : null,
  blockedAt: r.blocked_at,
  blockedReason: r.blocked_reason,
  blockedByTaskId: r.blocked_by_task_id,
  completedAt: r.completed_at,
  createdBy: r.created_by,
  customFields: toCustomFields(r.custom_fields),
  version: Number(r.version),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  archivedAt: r.archived_at,
})

export interface TaskStatusRow {
  readonly id: string
  readonly org_id: string
  readonly name: string
  readonly color: string | null
  readonly category: string
  readonly is_default: boolean
  readonly position: number | string
  readonly archived_at: Date | null
}

export const toTaskStatus = (r: TaskStatusRow): TaskStatus => ({
  id: r.id,
  orgId: r.org_id,
  name: r.name,
  color: r.color,
  category: r.category as TaskStatusCategory,
  isDefault: r.is_default,
  position: Number(r.position),
  archivedAt: r.archived_at,
})

export interface TaskPriorityRow {
  readonly id: string
  readonly org_id: string
  readonly name: string
  readonly color: string | null
  readonly position: number | string
  readonly archived_at: Date | null
}

export const toTaskPriority = (r: TaskPriorityRow): TaskPriority => ({
  id: r.id,
  orgId: r.org_id,
  name: r.name,
  color: r.color,
  position: Number(r.position),
  archivedAt: r.archived_at,
})

export interface AnnotationFieldRow {
  readonly id: string
  readonly org_id: string
  readonly annotation_type: string
  readonly name: string
  readonly kind: string
  readonly config: unknown
  readonly icon: string | null
  readonly position: number | string
  readonly archived_at: Date | null
}

export const toAnnotationField = (r: AnnotationFieldRow): AnnotationField => ({
  id: r.id,
  orgId: r.org_id,
  annotationType: r.annotation_type as AnnotationType,
  name: r.name,
  kind: r.kind as FieldKind,
  config: toFieldConfig(r.config),
  icon: r.icon,
  position: Number(r.position),
  archivedAt: r.archived_at,
})

// ── automations ────────────────────────────────────────────────────────────────
// The jsonb columns are opaque persisted DOCUMENTS (like dashboard bodies), so
// every mapper below is defensive: a row written by a newer client, or one whose
// referenced field was since archived, must still load rather than throw. Unknown
// keys survive the round-trip; malformed ones degrade to a safe default.

export interface AutomationRow {
  readonly id: string
  readonly org_id: string
  readonly name: string
  readonly enabled: boolean
  readonly trigger: unknown
  readonly conditions: unknown
  readonly match: string
  readonly actions: unknown
  readonly next_run_at: Date | null
  readonly last_run_at: Date | null
  readonly run_count: number | string
  readonly paused_reason: string | null
  readonly created_by: string | null
  readonly created_at: Date
  readonly updated_at: Date
  readonly archived_at: Date | null
}

/** Coerce a stored trigger document. An unreadable one degrades to a
 *  `record.changed` with no concept — which matches NOTHING useful but keeps the
 *  row listable and editable, rather than breaking the whole settings page. */
const toAutomationTrigger = (v: unknown): AutomationTrigger => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return { kind: "record.changed" }
  const o = v as Record<string, unknown>
  const kind = typeof o.kind === "string" ? o.kind : "record.changed"
  return { ...o, kind } as AutomationTrigger
}

/** Conditions ride as the shared `SidebarCondition[]`; drop anything that isn't
 *  a `{ field, op }` pair so one bad entry can't poison the set. */
const toConditions = (v: unknown): ReadonlyArray<SidebarCondition> =>
  Array.isArray(v)
    ? v.filter(
        (c): c is SidebarCondition =>
          !!c && typeof c === "object" && typeof (c as SidebarCondition).op === "string",
      )
    : []

/** Actions keep only entries with a `kind`; the runner then skips any kind it
 *  doesn't know (forward compatibility, same contract as widgets). */
const toActions = (v: unknown): ReadonlyArray<AutomationAction> =>
  Array.isArray(v)
    ? v.filter(
        (a): a is AutomationAction =>
          !!a && typeof a === "object" && typeof (a as AutomationAction).kind === "string",
      )
    : []

export const toAutomation = (r: AutomationRow): Automation => ({
  id: r.id,
  orgId: r.org_id,
  name: r.name,
  enabled: r.enabled,
  trigger: toAutomationTrigger(r.trigger),
  conditions: toConditions(r.conditions),
  match: r.match === "any" ? "any" : ("all" satisfies ConditionMatch),
  actions: toActions(r.actions),
  nextRunAt: r.next_run_at,
  lastRunAt: r.last_run_at,
  runCount: Number(r.run_count),
  pausedReason: (r.paused_reason as AutomationPausedReason | null) ?? null,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  archivedAt: r.archived_at,
})

export interface AutomationRunRow {
  readonly id: string
  readonly org_id: string
  readonly automation_id: string
  readonly event_id: number | string | null
  readonly subject_id: string | null
  readonly status: string
  readonly detail: unknown
  readonly started_at: Date
  readonly finished_at: Date | null
}

export const toAutomationRun = (r: AutomationRunRow): AutomationRun => ({
  id: r.id,
  orgId: r.org_id,
  automationId: r.automation_id,
  // bigint arrives as a string from pg; null stays null (a scheduled run).
  eventId: r.event_id === null ? null : Number(r.event_id),
  subjectId: r.subject_id,
  status: r.status as AutomationRunStatus,
  detail:
    r.detail && typeof r.detail === "object" && !Array.isArray(r.detail)
      ? (r.detail as AutomationRunDetail)
      : {},
  startedAt: r.started_at,
  finishedAt: r.finished_at,
})
