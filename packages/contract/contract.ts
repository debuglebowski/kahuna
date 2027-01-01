import { Effect, Schema, SchemaTransformation } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Rpc, RpcClient, RpcGroup } from "effect/rpc"

/**
 * The Kahuna RPC contract — the single typed source of truth shared by the
 * server (handlers) and the browser client. Imports ONLY effect, so it is safe
 * to bundle into the client (no engine / node deps).
 */

// ── wire schemas ──────────────────────────────────────────────────────────────

/**
 * An opaque value (record state, event payloads, widget params …) sent with
 * `JSON.stringify` semantics: a `Date` travels as its ISO string, `undefined`
 * properties are dropped, `NaN` becomes `null`. Decoding is the identity.
 *
 * Not `Schema.Unknown`: over a JSON serialization Effect 4 checks an `Unknown`
 * slot holds a JSON value AS-IS and refuses the rest, where Effect 3 handed it to
 * `JSON.stringify` untouched. Read-time state is not JSON as-is — a file
 * property's value carries `createdAt: Date` — so this keeps the wire exactly as
 * it was.
 */
const Opaque = Schema.declare((_: unknown): _ is unknown => true, {
  expected: "unknown",
  toCodecJson: () =>
    Schema.link<unknown>()(
      Schema.UndefinedOr(Schema.Json),
      SchemaTransformation.transform<unknown, Schema.Json | undefined>({
        decode: (json) => json,
        encode: (value) => {
          const text = JSON.stringify(value)
          return text === undefined ? undefined : (JSON.parse(text) as Schema.Json)
        },
      }),
    ),
})

/** Synthetic record version-state key carrying a record's own label ids (mirrors the
 *  engine's `LABELS_KEY`). Sent inside `createRecord.fields` / `updateRecord.patch`. */
export const LABELS_KEY = "__labels"

const State = Schema.Record(Schema.String, Opaque)

/** Product version lifecycle (mirrors the engine's `VersionStatus`). */
export const VersionStatus = Schema.Literals(["draft", "published"])
export type VersionStatus = typeof VersionStatus.Type

/** How far back edits reach on a versioned concept (mirrors the engine's
 *  `EditReach`). `draft` = a published version is frozen, edits need a fresh
 *  draft. `any` = any published version may be AMENDED in place, which everyone
 *  referencing that version sees. Ignored when versioning is off. */
export const EditReach = Schema.Literals(["draft", "any"])

/** DEFAULT read reach for a concept or field: org-wide, owners/admins only, or
 *  nobody-without-an-explicit-rule. The default layer of the access model; access
 *  rules are exceptions over it. */
export type EditReach = typeof EditReach.Type

/** Which publishes on a versioned concept need a named approver's sign-off
 *  (mirrors the engine's `ApprovalPolicy`): `none` (optional), or `all`. */
export const ApprovalPolicy = Schema.Literals(["none", "all"])
export type ApprovalPolicy = typeof ApprovalPolicy.Type

/** An open approval request on a draft. While present the draft is locked. */
export const PendingApproval = Schema.Struct({
  approverId: Schema.String,
  requestedBy: Schema.NullOr(Schema.String),
  /** ISO timestamp. */
  requestedAt: Schema.String,
  name: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  effectiveDate: Schema.NullOr(Schema.String),
  /** The approver's to-do task opened with the request (null if none). */
  taskId: Schema.NullOr(Schema.String),
})
export type PendingApproval = typeof PendingApproval.Type

/**
 * A version's release metadata: the policy "Document History" row (mirrors the
 * engine's `VersionRelease`). `publishedBy` / `approvedBy` are user ids from
 * authenticated events; `attributedAuthor` / `attributedApprover` are free-text
 * names recorded for imported history and backfills. Display prefers the former.
 */
export const VersionRelease = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  /** Document date, YYYY-MM-DD. Null ⇒ show the publish date. */
  effectiveDate: Schema.NullOr(Schema.String),
  publishedBy: Schema.NullOr(Schema.String),
  approvedBy: Schema.NullOr(Schema.String),
  approvedAt: Schema.NullOr(Schema.String),
  attributedAuthor: Schema.NullOr(Schema.String),
  attributedApprover: Schema.NullOr(Schema.String),
  /** Imported history row: content not captured (cloned from the oldest real version). */
  historical: Schema.Boolean,
  pending: Schema.NullOr(PendingApproval),
  lastRejection: Schema.NullOr(
    Schema.Struct({
      by: Schema.NullOr(Schema.String),
      at: Schema.String,
      reason: Schema.NullOr(Schema.String),
    }),
  ),
})
export type VersionRelease = typeof VersionRelease.Type

/** A version with no release metadata yet (every pre-feature row). */
export const EMPTY_RELEASE: VersionRelease = {
  name: null,
  note: null,
  effectiveDate: null,
  publishedBy: null,
  approvedBy: null,
  approvedAt: null,
  attributedAuthor: null,
  attributedApprover: null,
  historical: false,
  pending: null,
  lastRejection: null,
}

/**
 * Suggest the next version name from the previous one by bumping its LAST
 * number: "1.1.0" → "1.1.1", "v3" → "v4", "Rev 7" → "Rev 8". No previous name,
 * or one without a number, suggests "1.0". Names are free text — this is only a
 * pre-fill the user edits, never a scheme. Shared by the SPA and the CLI.
 */
export const nextVersionName = (previous: string | null | undefined): string => {
  const p = previous?.trim()
  const m = p ? /(\d+)(\D*)$/.exec(p) : null
  if (!p || !m) return "1.0"
  const digits = m[1] as string
  const bumped = String(Number(digits) + 1).padStart(digits.length, "0")
  return `${p.slice(0, m.index)}${bumped}${m[2]}`
}

/** The newest NAMED published version's name in a lineage (by seq), or null. The
 *  input to {@link nextVersionName}. */
export const latestVersionName = (
  versions: ReadonlyArray<{
    readonly versionSeq: number
    readonly versionStatus: VersionStatus
    readonly release: { readonly name: string | null }
  }>,
): string | null =>
  [...versions]
    .filter((v) => v.versionStatus === "published" && v.release.name)
    .sort((a, b) => b.versionSeq - a.versionSeq)[0]?.release.name ?? null

/** The date a version stands for in the history: its document date, else the
 *  publish day, else the creation day (YYYY-MM-DD). */
export const versionDate = (v: {
  readonly publishedAt: Date | null
  readonly createdAt: Date
  readonly release: { readonly effectiveDate: string | null }
}): string => v.release.effectiveDate ?? (v.publishedAt ?? v.createdAt).toISOString().slice(0, 10)

const RecordVersionFields = {
  id: Schema.String,
  conceptId: Schema.String,
  /** The lineage this version belongs to. For a non-versioned concept, 1:1 with id. */
  recordId: Schema.String,
  state: State,
  /** Optimistic-concurrency event counter (not the product version). */
  version: Schema.Number,
  /** Product version status: 'draft' (editable) | 'published' (frozen). */
  versionStatus: VersionStatus,
  /** Sequence within the lineage (1,2,3…). */
  versionSeq: Schema.Number,
  publishedAt: Schema.NullOr(Schema.DateFromString),
  /** Release metadata: name, change note, approval. */
  release: VersionRelease,
  createdAt: Schema.DateFromString,
  archivedAt: Schema.NullOr(Schema.DateFromString),
}
export const RecordVersion = Schema.Struct(RecordVersionFields)

/** Release text as sent on publish / info edits (each optional; null clears). */
const ReleaseInfoFields = {
  name: Schema.optional(Schema.NullOr(Schema.String)),
  note: Schema.optional(Schema.NullOr(Schema.String)),
  /** YYYY-MM-DD. */
  effectiveDate: Schema.optional(Schema.NullOr(Schema.String)),
}
export type RecordVersion = typeof RecordVersion.Type

/** A logical record (lineage) — referenced as "Latest"; whole-record archive lives here. */
export const KmRecord = Schema.Struct({
  id: Schema.String,
  conceptId: Schema.String,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type KmRecord = typeof KmRecord.Type

/** A relation edge in its new reference shape. `toVersionId` null = general ("Latest"). */
export const Relation = Schema.Struct({
  id: Schema.String,
  fieldId: Schema.String,
  fromId: Schema.String,
  toRecordId: Schema.String,
  toVersionId: Schema.NullOr(Schema.String),
  toId: Schema.String,
})
export type Relation = typeof Relation.Type

/** A relation-picker candidate: the head (latest published) of a target record. */
export const RecordPick = Schema.Struct({
  recordId: Schema.String,
  recordVersionId: Schema.String,
  label: Schema.String,
  versionSeq: Schema.Number,
  versionStatus: VersionStatus,
})
export type RecordPick = typeof RecordPick.Type

// A tile on the 12-col record version-detail grid: one or more content keys (rendered
// as tabs when >1; opaque strings here — the client drops ones it doesn't know)
// plus grid coords. Shared by a concept's default layout (`Concept.recordView`)
// and the per-user view-prefs custom layouts.
export const RecordViewTile = Schema.Struct({
  id: Schema.String,
  contents: Schema.Array(Schema.String),
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
})
export type RecordViewTile = typeof RecordViewTile.Type

export const RecordViewLayout = Schema.Struct({
  tiles: Schema.Array(RecordViewTile),
})
export type RecordViewLayout = typeof RecordViewLayout.Type

/** A concept's records shown in the task list: a record assigned (via a `user`
 *  field) to a member appears in that member's task list until its status reaches
 *  one of `closedValues`. Every id is a field id of the same concept. */
export const TaskSource = Schema.Struct({
  /** Off is explicit: it keeps an integration from re-applying its default. */
  enabled: Schema.Boolean,
  assigneeFieldId: Schema.String,
  statusFieldId: Schema.NullOr(Schema.String),
  closedValues: Schema.Array(Schema.String),
  dueFieldId: Schema.NullOr(Schema.String),
})
export type TaskSource = typeof TaskSource.Type

export const Concept = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  /** Optional plural display label; sidebar prefers it, falling back to `name`. */
  pluralName: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  /** Display glyph: a literal emoji or a curated lucide icon name prefixed
   *  `lucide:` (e.g. `lucide:Building2`); null renders none. */
  icon: Schema.NullOr(Schema.String),
  /** Optional display color (hex, same pill palette as labels) used to tint the
   *  concept wherever record versions are visualised; null renders neutral. */
  color: Schema.NullOr(Schema.String),
  /** Connector-owned "managed concept" kind (e.g. `"linear"`, `"google.gmail"`)
   *  when an integration sync owns this concept's schema + record versions, else null.
   *  Drives read-only guards + the opinionated record version detail view. */
  managedBy: Schema.NullOr(Schema.String),
  /** Label ids inherited by every record version (static); and snapshotted onto new
   *  record versions (default). Both drawn from the org-wide label vocabulary. */
  staticLabelIds: Schema.Array(Schema.String),
  defaultLabelIds: Schema.Array(Schema.String),
  /** Opt-in per-concept versioning (draft→published versions + pinned references). */
  versioningEnabled: Schema.Boolean,
  /** Which of this concept's versions are editable; only meaningful when
   *  `versioningEnabled`. See {@link EditReach}. */
  editReach: EditReach,
  /** Which publishes need a named approver (only meaningful with versioning on). */
  approvalPolicy: ApprovalPolicy,
  /** Opt-in "single record": the concept holds exactly ONE record, always
   *  present and neither archivable nor purgeable while on. Reachable at
   *  `/c/<slug>`. Toggled ONLY via `setConceptSingleRecord` (never
   *  `updateConcept` — the toggle also creates/guards the record). */
  singleRecord: Schema.Boolean,
  /** Org-wide default record version-detail layout (a 12-col tile grid); null = the
   *  built-in default preset. Set in concept settings → Layout. */
  recordView: Schema.NullOr(RecordViewLayout),
  /** Field id whose value is this concept's record version display label ("title");
   *  any scalar field. Null = unconfigured (fallback to first text field).
   *  Integration-set + UI-locked on a managed concept. */
  titleFieldId: Schema.NullOr(Schema.String),
  /** Opt-in "show in the task list"; null = never configured. Set via
   *  `setConceptTaskSource` (allowed on managed concepts too). */
  taskSource: Schema.NullOr(TaskSource),
  /** Archive marker: non-null = archived (hidden from the live list, restorable). */
  archivedAt: Schema.NullOr(Schema.DateFromString),
  /** Total records (live + archived) — present only on a `withCounts` list. */
  recordCount: Schema.optional(Schema.Number),
})
export type Concept = typeof Concept.Type

/** A label in the org-wide, flat vocabulary. */
export const Label = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  /** A plain flag for now (rendered with a crown); future features key off it. */
  primary: Schema.Boolean,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type Label = typeof Label.Type

export const FieldKind = Schema.Literals([
  "text",
  "number",
  "date",
  "bool",
  "enum",
  "relation",
  "file",
  "computed",
  "user",
  "json",
  "money",
  "richtext",
])
export type FieldKind = typeof FieldKind.Type

/** Mirrors the engine's `FieldConfig` (kept here so the contract stays engine-free). */
export const FieldConfig = Schema.Struct({
  options: Schema.optional(Schema.Array(Schema.String)),
  /** enum: display color per option (`value -> #rrggbb`); missing = neutral. */
  optionColors: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  transitions: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  /** relation: the target concept's id (the relation's identity is the field id). */
  target: Schema.optional(Schema.String),
  cardinality: Schema.optional(Schema.Literals(["one", "many"])),
  /** relation: how the TARGET side names the connection (e.g. "Employees" on
   *  Company reads "Employer" from the Person side); absent = field name. */
  inverseName: Schema.optional(Schema.String),
  /** relation: plural of `inverseName`; the UI picks singular/plural by count. */
  inversePluralName: Schema.optional(Schema.String),
  /** relation: open referenced records with this record-dashboard id (a 'record'
   *  dashboard owned by `target`); absent = that concept's default record view. */
  recordDashboardId: Schema.optional(Schema.NullOr(Schema.String)),
  computedKind: Schema.optional(Schema.Literals(["decay", "momentum"])),
  params: Schema.optional(Schema.Record(Schema.String, Opaque)),
  /** any scalar kind: store/validate a list of values. `file`: any number of
   *  files (ordered) instead of exactly one. */
  multiple: Schema.optional(Schema.Boolean),
  /** text/number: an extra format constraint. */
  format: Schema.optional(Schema.String),
  /** scalar kinds: how required a value is. `required` blocks create/clearing
   *  (and publish on versioned concepts); `flagged` only surfaces missing values
   *  in the UI. Absent = optional. */
  requirement: Schema.optional(Schema.Literals(["required", "flagged", "optional"])),
  /** text/number/date/enum/user/money: no two records may hold the same value —
   *  archived included (only purge releases), text case-insensitive (never
   *  combined with `multiple`). */
  unique: Schema.optional(Schema.Boolean),
})
export type FieldConfig = typeof FieldConfig.Type

export const Field = Schema.Struct({
  id: Schema.String,
  conceptId: Schema.String,
  name: Schema.String,
  kind: FieldKind,
  formula: Schema.NullOr(Schema.String),
  config: FieldConfig,
  /** Per-field ownership marker (mirrors `Concept.managedBy`): the integration
   *  kind (e.g. `"google.gmail"`) for a connector-synced, read-only field, else
   *  null for a user-added field. On a managed concept, synced fields carry the
   *  kind while user fields stay null — so members may add + edit their own. */
  managedBy: Schema.NullOr(Schema.String),
  /** Display glyph: literal emoji or `lucide:Name` (see `Concept.icon`). */
  icon: Schema.NullOr(Schema.String),
  /** Display order within the concept (ascending); ties broken by name. */
  position: Schema.Number,
  /** Archive marker: non-null = archived (hidden from the live list, restorable). */
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type Field = typeof Field.Type

/** Upload ceiling, in bytes — the ONE definition: the engine enforces it, the
 *  upload route answers 413 above it, the SPA refuses before sending. Bytes are
 *  streamed to blob storage (never buffered whole), so this is policy, not a
 *  memory bound. Bun's `maxRequestBodySize` is derived from it (server/index.ts);
 *  a proxy/ingress in front of the deployment must allow it too. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

/** An upload's body is the raw file; its name rides in this header,
 *  percent-encoded (`encodeURIComponent`) — header values are Latin-1. */
export const UPLOAD_FILENAME_HEADER = "x-file-name"

/** A new file VERSION's optional note, percent-encoded like the filename. */
export const UPLOAD_NOTE_HEADER = "x-version-note"

/**
 * The headers of an upload request (body = the raw file) — the ONE spelling of
 * the wire format, used by the SPA and the CLI alike so neither can drift from
 * the other. No type → no `content-type`, and the row's mimeType stays null.
 * Content-Length is the sender's business: a browser forbids setting it.
 */
export const uploadHeaders = (file: {
  readonly name: string
  readonly type?: string | null
}): Record<string, string> => ({
  ...(file.type ? { "content-type": file.type } : {}),
  [UPLOAD_FILENAME_HEADER]: encodeURIComponent(file.name),
})

/** A file (the binary side of the annotation substrate). Bytes move over plain
 *  HTTP (raw body up, binary down — see server/router.ts); this is the metadata
 *  the RPCs list and mutate. Exactly one owner: `recordId` = the host lineage of a
 *  record, `bucketId` = a Files widget that owns its files outright. */
export const Attachment = Schema.Struct({
  id: Schema.String,
  recordId: Schema.NullOr(Schema.String),
  bucketId: Schema.NullOr(Schema.String),
  /** Record files only: the file PROPERTY (a `kind: "file"` field) this file is a
   *  value of; null = a loose file shown only in the record's Files panel. A
   *  property file is an ordinary record file — same storage, same rights. */
  fieldId: Schema.NullOr(Schema.String),
  /** Order within a multi-file property (asc). 0 for loose files. */
  position: Schema.Number,
  /** Set ⇔ a STAGED upload: no owner yet, visible to its uploader only, removed
   *  at this time unless a `createRecord({ files })` claims it. */
  stagedUntil: Schema.NullOr(Schema.DateFromString),
  filename: Schema.String,
  mimeType: Schema.NullOr(Schema.String),
  sizeBytes: Schema.NullOr(Schema.Number),
  /** Uploader (bauth_user.id). Record files: anyone who may write the record
   *  may archive/delete; widget files: the uploader or an admin. */
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.DateFromString,
  /** Archive marker: non-null = archived (hidden from the live list, restorable). */
  archivedAt: Schema.NullOr(Schema.DateFromString),
  /** Latest version number; `mimeType`/`sizeBytes` and the download are its. */
  version: Schema.Number,
  /** Live versions (neither archived nor deleted), the latest included. */
  versionCount: Schema.Number,
  /** When / by whom the latest version was uploaded (= the file's for v1). */
  versionCreatedAt: Schema.DateFromString,
  versionCreatedBy: Schema.NullOr(Schema.String),
})
export type Attachment = typeof Attachment.Type

/** One version of a record file. `n` counts from 1 and is never reused; a
 *  deleted version stays as a tombstone (`purgedAt` set, no bytes). The highest
 *  `n` is the latest — never archived or deleted on its own. Bytes: GET
 *  /api/attachments/:id/versions/:n/download[?inline]. */
export const AttachmentVersion = Schema.Struct({
  attachmentId: Schema.String,
  n: Schema.Number,
  /** The name this version was uploaded under (the file keeps its first name). */
  filename: Schema.String,
  mimeType: Schema.NullOr(Schema.String),
  sizeBytes: Schema.NullOr(Schema.Number),
  note: Schema.NullOr(Schema.String),
  /** Set ⇔ made by "restore as latest": the version whose bytes it copies. */
  restoredFrom: Schema.NullOr(Schema.Number),
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.DateFromString,
  archivedAt: Schema.NullOr(Schema.DateFromString),
  archivedBy: Schema.NullOr(Schema.String),
  purgedAt: Schema.NullOr(Schema.DateFromString),
  purgedBy: Schema.NullOr(Schema.String),
})
export type AttachmentVersion = typeof AttachmentVersion.Type

/** A version change's result: the file (new latest / counts) and the version. */
export const AttachmentVersionChange = Schema.Struct({
  attachment: Attachment,
  version: AttachmentVersion,
})
export type AttachmentVersionChange = typeof AttachmentVersionChange.Type

/**
 * A file property's value, as it appears in `RecordVersion.state[fieldId]` on
 * reads (`listRecords` / `getRecord`): projected from the record's attachments at
 * read time, never stored. `multiple` → `FileRef[]` (position order), single →
 * one `FileRef`; absent when the property holds no file. Never writable through
 * `updateRecord` — upload with `?field=`, then `moveFile` / `reorderFieldFiles`.
 */
export const FileRef = Schema.Struct({
  id: Schema.String,
  filename: Schema.String,
  mimeType: Schema.NullOr(Schema.String),
  sizeBytes: Schema.NullOr(Schema.Number),
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.DateFromString,
})
export type FileRef = typeof FileRef.Type

export const FeedItem = Schema.Struct({
  id: Schema.Number,
  occurredAt: Schema.DateFromString,
  actor: Schema.NullOr(Schema.String),
  /** Channel the change came through — a connector id (`zero`, `apollo`) when an
   *  integration made it on the actor's behalf; null/absent = direct. */
  via: Schema.optional(Schema.NullOr(Schema.String)),
  eventType: Schema.String,
  subjectKind: Schema.String,
  subjectId: Schema.String,
  /** Raw engine event payload (field patch, note body, task transition, …) —
   *  the feed derives inline snippets and the expanded detail view from it. */
  payload: Schema.optional(Opaque),
  /** Field-edit events only: the value each patched field held before, keyed
   *  by field id — folded server-side (events store only the new values). */
  previous: Schema.optional(Opaque),
})
export type FeedItem = typeof FeedItem.Type

/** One record version connected to another via a relation, with its concept resolved. */
export const RelatedRecord = Schema.Struct({
  relationId: Schema.String,
  /** The relation field def this edge realises (identity); name is decorative. */
  fieldId: Schema.String,
  relationName: Schema.String,
  /** The field's inverse-side labels (config.inverseName/...PluralName), resolved
   *  server-side so `in` entries can be headed without the foreign field def. */
  relationInverseName: Schema.NullOr(Schema.String),
  relationInversePluralName: Schema.NullOr(Schema.String),
  /** Server-resolved display label of the connected record version (its state is keyed
   *  by field id, which the client can't resolve without that concept's fields). */
  label: Schema.String,
  /** `out` = this record version is the relation's `from`; `in` = it is the `to`. */
  direction: Schema.Literals(["out", "in"]),
  conceptId: Schema.String,
  conceptName: Schema.String,
  /** True if this edge pins a specific published version; false = "Latest" (general). */
  pinned: Schema.Boolean,
  /** The resolved target version (the pinned version, or the current Latest). May be
   *  null when a general ref currently has no published version (dangling). */
  recordVersion: Schema.NullOr(RecordVersion),
})
export type RelatedRecord = typeof RelatedRecord.Type

/** A single record version plus everything needed to render its detail view. */
export const RecordDetail = Schema.Struct({
  recordVersion: RecordVersion,
  concept: Concept,
  fields: Schema.Array(Field),
  related: Schema.Array(RelatedRecord),
  /** Live relation fields on OTHER concepts targeting this one — the inbound
   *  side of this record version's connections (drives inverse-side add/remove). */
  inboundRelationFields: Schema.Array(Field),
  /** Inherited from the concept (static) — shown as locked chips. */
  staticLabels: Schema.Array(Label),
  /** This record version's own labels (from `state.__labels`), resolved and editable. */
  labels: Schema.Array(Label),
})
export type RecordDetail = typeof RecordDetail.Type

/** A node in the concept graph — one concept. */
export const ConceptGraphNode = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  /** Display glyph: literal emoji or `lucide:Name` (see `Concept.icon`). */
  icon: Schema.NullOr(Schema.String),
  /** Connector-managed kind (e.g. `"linear"`, `"google.gmail"`) when this concept
   *  is owned by an integration sync, else null — drives the graph's "integration
   *  concept" marker. */
  managedBy: Schema.NullOr(Schema.String),
})
export type ConceptGraphNode = typeof ConceptGraphNode.Type

/** A directed edge — a relation field on `from` pointing at concept `to`. */
export const ConceptGraphEdge = Schema.Struct({
  id: Schema.String,
  from: Schema.String,
  to: Schema.String,
  relationType: Schema.String,
  /** Inverse-side label (config.inverseName); null = unnamed. */
  inverseName: Schema.NullOr(Schema.String),
  cardinality: Schema.Literals(["one", "many"]),
  fieldName: Schema.String,
})
export type ConceptGraphEdge = typeof ConceptGraphEdge.Type

/** A `user`-kind field on `from` — points at org members, not a concept, so it
 *  is not a {@link ConceptGraphEdge}. The graph draws these to a built-in
 *  Members node. */
export const ConceptGraphUserEdge = Schema.Struct({
  /** The field id. */
  id: Schema.String,
  from: Schema.String,
  fieldName: Schema.String,
  multiple: Schema.Boolean,
})
export type ConceptGraphUserEdge = typeof ConceptGraphUserEdge.Type

/** Graph node ids that are platform-defined, not concepts. `__members` = the
 *  Member node (target of `user` fields). Saved layout positions for these keys
 *  survive the server's prune-to-concepts pass. Mirrors the engine's
 *  `BUILTIN_GRAPH_NODE_IDS` (pinned equal by a server test). */
export const MEMBER_GRAPH_NODE_ID = "__members"
export const BUILTIN_GRAPH_NODE_IDS = [MEMBER_GRAPH_NODE_ID] as const

/** Concepts + their relationships, for the settings graph view. */
export const ConceptGraph = Schema.Struct({
  nodes: Schema.Array(ConceptGraphNode),
  edges: Schema.Array(ConceptGraphEdge),
  userEdges: Schema.Array(ConceptGraphUserEdge),
})
export type ConceptGraph = typeof ConceptGraph.Type

/** Saved canvas positions for the concept graph: concept id → { x, y }.
 *  Shared org-wide presentation state (like sidebar views — no admin gate).
 *  Coordinates must be finite — NaN/Infinity would poison the stored layout. */
const FiniteNumber = Schema.Number.check(Schema.isFinite())
export const GraphLayout = Schema.Record(
  Schema.String,
  Schema.Struct({ x: FiniteNumber, y: FiniteNumber }),
)
export type GraphLayout = typeof GraphLayout.Type

/** Concept graph look settings. Every field optional: the client fills
 *  defaults and clamps ranges (packages/app/src/lib/graphStyle.ts), so the
 *  wire shape can grow without a migration. */
export const GraphStyle = Schema.Struct({
  layoutMethod: Schema.optional(Schema.Literals(["auto", "organic"])),
  direction: Schema.optional(Schema.Literals(["down", "right"])),
  nodeSpacing: Schema.optional(Schema.Number),
  layerSpacing: Schema.optional(Schema.Number),
  groupSpacing: Schema.optional(Schema.Number),
  cornerRadius: Schema.optional(Schema.Number),
  lineShape: Schema.optional(Schema.Literals(["square", "smooth"])),
  lineSpacing: Schema.optional(Schema.Number),
  clearance: Schema.optional(Schema.Number),
  lineWidth: Schema.optional(Schema.Number),
  labels: Schema.optional(Schema.Literals(["both", "forward", "none"])),
  labelDirection: Schema.optional(Schema.Literals(["horizontal", "along"])),
  labelScale: Schema.optional(Schema.Number),
  rerouteWhileDragging: Schema.optional(Schema.Boolean),
  snapToGrid: Schema.optional(Schema.Boolean),
  cardScale: Schema.optional(Schema.Number),
  builtinCards: Schema.optional(Schema.Literals(["shared", "perConcept"])),
})
export type GraphStyle = typeof GraphStyle.Type

// ── shared filter conditions ───────────────────────────────────────────────────
// Used by the dashboard widget schemas below (and FilterBar); the "Sidebar"
// prefix is historical — sidebar sections no longer carry conditions.

/** One filter condition. `field` = a field id, or `__labels` for the label ops.
 *  Value shape varies by op: `between` = [min, max], `in`/`notIn` = an array,
 *  `empty`/`notEmpty`/`isMe` ignore it. Op set is APPEND-ONLY (bodies holding
 *  conditions are opaque persisted documents old clients must keep parsing). */
export const SidebarCondition = Schema.Struct({
  field: Schema.String,
  op: Schema.Literals([
    "eq",
    "hasLabel",
    "neq",
    "contains",
    "empty",
    "notEmpty",
    "gt",
    "gte",
    "lt",
    "lte",
    "between",
    "in",
    "notIn",
    "isMe",
    "notHasLabel",
    // Transition ops — only meaningful in an automation, where a previous state
    // exists to compare against. Elsewhere they never match (see conditions.ts).
    "changedTo",
    "changedFrom",
  ]),
  /** REQUIRED key: pass `null` for "no value", never `undefined` — the client
   *  strips undefined keys (`stripUndefined`), and a missing key fails to encode. */
  value: Opaque,
})
export type SidebarCondition = typeof SidebarCondition.Type

/** How a condition set combines: every condition or at least one (absent = all). */
const ConditionMatch = { match: Schema.optional(Schema.Literals(["all", "any"])) }

// ── sidebar views (configurable nav layouts) ───────────────────────────────────
// A View is an ordered stack of sections, switched via the sidebar pager. The
// whole layout is `SidebarViewBody`; the server only persists/serves the
// document. The global nav records (Overview, Tasks, …) render in a fixed block
// above the sections unless placed into one (a `global:<key>` entry).

export const SidebarSection = Schema.Struct({
  id: Schema.String,
  title: Schema.NullOr(Schema.String),
  icon: Schema.NullOr(Schema.String),
  collapsed: Schema.optional(Schema.Boolean),
  /** Ordered, explicitly-placed entries: a dashboard uuid, or `global:<key>`
   *  for a placed global nav record. Unknown/deleted ids are skipped at render
   *  time (kept in the body so nothing is silently pruned). */
  entryIds: Schema.Array(Schema.String),
})
export type SidebarSection = typeof SidebarSection.Type

export const SidebarViewBody = Schema.Struct({
  sections: Schema.Array(SidebarSection),
})
export type SidebarViewBody = typeof SidebarViewBody.Type

export const SidebarView = Schema.Struct({
  id: Schema.String,
  /** null = org-shared (any member); non-null = personal to that user. */
  ownerId: Schema.NullOr(Schema.String),
  name: Schema.String,
  icon: Schema.NullOr(Schema.String),
  position: Schema.Number,
  hidden: Schema.Boolean,
  body: SidebarViewBody,
})
export type SidebarView = typeof SidebarView.Type

// ── dashboards (configurable widget canvases) ──────────────────────────────────
// A Dashboard is a grid canvas of widgets. The whole layout is `DashboardBody`
// and is resolved CLIENT-SIDE against the live concept/record version/event collections
// — the server only persists/serves the document. The widget union is APPEND-ONLY
// (a closed union breaks old clients on reshape); add new widget types at the end.

/** LEGACY pre-auto-layout placement (react-grid-layout coords). Kept optional so
 *  old stored bodies still decode; the client migrates them to the tree model
 *  (`Dim`-sized nodes) on load. New bodies omit it. */
const WidgetLayout = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
  wUnit: Schema.optional(Schema.Literals(["fr", "px", "pct"])),
  hUnit: Schema.optional(Schema.Literals(["fr", "px", "pct"])),
  wFr: Schema.optional(Schema.Number),
})

/** A node's size along one axis, in 48-tile units (the window is 48×48 tiles).
 *  `fr` = flex weight: claims a share of the parent's LEFTOVER tiles along the
 *  parent's direction (0 when none are left). `tiles`/`pct` are fixed sizes;
 *  `min`/`max` (tiles) clamp the result. */
const Dim = Schema.Struct({
  unit: Schema.Literals(["tiles", "fr", "pct"]),
  value: Schema.Number,
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
})

/** Fields shared by every widget. `w`/`h` are the auto-layout size; `layout` is
 *  the legacy placement (migrated away on load). Both optional during the
 *  transition — the client normalizes either into a sized tree node. */
const widgetBase = {
  id: Schema.String,
  title: Schema.NullOr(Schema.String),
  icon: Schema.optional(Schema.NullOr(Schema.String)),
  layout: Schema.optional(WidgetLayout),
  w: Schema.optional(Dim),
  h: Schema.optional(Dim),
  /** Presentation variant id — a key into the client `VARIANT_CATALOG` for this
   *  widget type (which carries the label, optional preview, and any config
   *  preset applied on select). Free-form string by design: adding a variant is
   *  a catalog edit, never a schema/API change. Absent = the type's first
   *  catalog entry (its default). */
  variant: Schema.optional(Schema.String),
  /** Inner padding of the widget's tile, in px. Absent = the canvas default.
   *  0 = full bleed: content runs to the tile's edge and the tile drops its card
   *  chrome (border/background), for a widget that frames itself. */
  padding: Schema.optional(Schema.Number),
}
/** `conceptId` is optional on every concept-scoped widget so the same body can
 *  render in per-concept context (implicit conceptId) later. */
const ConceptScoped = { conceptId: Schema.optional(Schema.NullOr(Schema.String)) }
/** On a RECORD dashboard, a concept-scoped widget may narrow its population to the
 *  CURRENT record's related record versions via this relation field id (instead of the
 *  whole concept). Ignored on a 'page' dashboard or when absent. */
const RecordRelationScoped = { relationFieldId: Schema.optional(Schema.NullOr(Schema.String)) }

/** One curated shortcut. `ref` is a record-version id, dashboard id, or URL per
 *  `kind`; `label` is a display snapshot (dashboards re-resolve to the live name).
 *  Used by the Shortcuts widget and the Welcome widget's quick links.
 *  `"instance"` accepted for one release to decode rows saved before the
 *  vocabulary rename; drop once `dashboards.body` has no more legacy rows. */
const ShortcutItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["recordVersion", "instance", "dashboard", "url"]),
  ref: Schema.String,
  label: Schema.optional(Schema.NullOr(Schema.String)),
  icon: Schema.optional(Schema.NullOr(Schema.String)),
})

const MetricWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  ...RecordRelationScoped,
  type: Schema.Literal("metric"),
  conditions: Schema.Array(SidebarCondition),
  ...ConditionMatch,
  agg: Schema.Literals(["count", "sum", "avg"]),
  field: Schema.optional(Schema.NullOr(Schema.String)),
  /** Caption under the hero number; absent/empty = auto ("Deals" / "sum of X"). */
  label: Schema.optional(Schema.NullOr(Schema.String)),
  format: Schema.optional(Schema.Literals(["plain", "compact", "currency", "percent"])),
  /** Secondary stat: change vs the value N days ago (record version-createdAt based). */
  delta: Schema.optional(Schema.Literals(["off", "7d", "30d"])),
  includeArchived: Schema.optional(Schema.Boolean),
})
const ListWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  ...RecordRelationScoped,
  type: Schema.Literal("list"),
  conditions: Schema.Array(SidebarCondition),
  ...ConditionMatch,
  orderBy: Schema.optional(Schema.NullOr(Schema.String)),
  /** Direction for `orderBy` (type-aware: numbers/money/dates compare by value,
   *  enums by option order; empty values always last). Absent = asc. */
  orderDir: Schema.optional(Schema.Literals(["asc", "desc"])),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
  columns: Schema.optional(Schema.Array(Schema.String)),
  archived: Schema.optional(Schema.Literals(["exclude", "include", "only"])),
  /** `grouped` variant: enum field id to section rows by; absent = prompt to
   *  pick one (no implicit default). */
  groupBy: Schema.optional(Schema.NullOr(Schema.String)),
  /** `rows` variant: enum field id whose option color drives the status dot;
   *  absent = first enum. */
  statusField: Schema.optional(Schema.NullOr(Schema.String)),
  /** Open rows with this record-dashboard id (a 'record' dashboard of the row's
   *  concept); absent = that concept's default record view. */
  recordDashboardId: Schema.optional(Schema.NullOr(Schema.String)),
})
const BreakdownWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  ...RecordRelationScoped,
  type: Schema.Literal("breakdown"),
  conditions: Schema.Array(SidebarCondition),
  ...ConditionMatch,
  groupBy: Schema.String,
  /** Per-group measure: record count (absent = count), or sum/avg of `field`. */
  agg: Schema.optional(Schema.Literals(["count", "sum", "avg"])),
  /** Number or money field id to sum/avg (ignored for count). */
  field: Schema.optional(Schema.NullOr(Schema.String)),
  /** Presentation: vertical bars / pie (recharts), ranked horizontal bars,
   *  donut-with-total, a 100%-stacked composition bar, or a numeric table. */
  chart: Schema.Literals(["bar", "pie", "bars-h", "donut", "stacked", "table"]),
  /** `count` = by the measured value, largest first (the name predates `agg`);
   *  `field` = the enum's configured option order (falls back to label). */
  sort: Schema.optional(Schema.Literals(["count", "label", "field"])),
  /** Value labels on bars / in the legend. `count` = the measured value. */
  values: Schema.optional(Schema.Literals(["count", "percent", "both"])),
  /** Collapse groups past this many into an "Other" bucket; null/absent = all. */
  maxGroups: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Table chart only: add a per-group trend sparkline + delta over this window. */
  delta: Schema.optional(Schema.Literals(["off", "7d", "30d"])),
})
const AttentionWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("attention"),
  computedField: Schema.optional(Schema.NullOr(Schema.String)),
  bands: Schema.optional(Schema.Array(Schema.Literals(["cooling", "cold", "heating", "steady"]))),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
  /** "34d" quiet-duration per stale row (default on). */
  showDays: Schema.optional(Schema.Boolean),
  /** Pre-filter the population before the rollup; absent = all record versions. */
  conditions: Schema.optional(Schema.Array(SidebarCondition)),
  ...ConditionMatch,
})
const TrendWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("trend"),
  eventTypes: Schema.optional(Schema.Array(Schema.String)),
  bucket: Schema.Literals(["day", "week"]),
  since: Schema.Literals(["7d", "30d", "90d"]),
  chart: Schema.optional(Schema.Literals(["area", "bars"])),
  /** Header verdict: % change vs the prior period of the same length. */
  showDelta: Schema.optional(Schema.Boolean),
})
const ActivityWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("activity"),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Inline payload snippets ("stage: open → nego", note previews). */
  showDiffs: Schema.optional(Schema.Boolean),
  /** Client-side event-type filter (e.g. notes only); absent = all. */
  eventTypes: Schema.optional(Schema.Array(Schema.String)),
})
/** On a RECORD dashboard, narrow an analytics query to THIS record: read the
 *  record's `fieldId` value and send it as an external `property` filter. Absent
 *  (or on a 'page' dashboard) = the whole org's series. */
const AnalyticsRecordFilter = Schema.Struct({
  /** Field id on the record's concept whose value identifies it externally
   *  (e.g. an email or domain field). */
  fieldId: Schema.String,
  /** The provider-side property to match that value against. */
  property: Schema.String,
})
/**
 * Aggregated time-series from an external analytics provider (PostHog today).
 * The ONLY data-bound widget whose numbers come from a server-side aggregation
 * rather than client-side grouping over concept record versions — so it carries a
 * query config instead of a `conceptId`. The same type serves page dashboards
 * (org-wide) and record dashboards (via `recordFilter`), since the record case
 * is the identical query plus one filter.
 */
const AnalyticsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("analytics"),
  /** Which provider answers the query. A union of one today; adding a provider
   *  is a new member + a server branch, never a new widget type. */
  provider: Schema.Literal("posthog"),
  /** `active_users` = distinct people, `event_count` = raw event volume,
   *  `custom` = the provider query in `query` answers instead. */
  metric: Schema.Literals(["active_users", "event_count", "custom"]),
  /** Raw provider query (HogQL), used only when `metric` is "custom". Must
   *  return columns aliased `bucket`, `value` and optionally `series`; the
   *  window (`{from}`/`{to}`) and the resolved record value (`{recordValue}`)
   *  are bound as params, never interpolated. */
  query: Schema.optional(Schema.NullOr(Schema.String)),
  /** Restrict to one event name; absent/null = all events. Structured only. */
  event: Schema.optional(Schema.NullOr(Schema.String)),
  /** Bucket width. Structured only — a custom query buckets itself. */
  interval: Schema.Literals(["day", "week", "month"]),
  since: Schema.Literals(["7d", "30d", "90d"]),
  /** Provider property to split into one series per value ("the label Y"). */
  breakdown: Schema.optional(Schema.NullOr(Schema.String)),
  chart: Schema.optional(Schema.Literals(["area", "bars", "table"])),
  /** Header verdict: % change vs the prior period of the same length. */
  showDelta: Schema.optional(Schema.Boolean),
  recordFilter: Schema.optional(Schema.NullOr(AnalyticsRecordFilter)),
})
// The remaining widgets render org-global surfaces — no record version data scoping.
const TasksWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("tasks"),
  /** Default assignee scope; the in-tile toolbar can change it at runtime. */
  assignee: Schema.optional(Schema.Literals(["all", "me", "none"])),
  showToolbar: Schema.optional(Schema.Boolean),
  showComposer: Schema.optional(Schema.Boolean),
  showDone: Schema.optional(Schema.Boolean),
  groupBy: Schema.optional(Schema.Literals(["schedule", "status", "priority", "none"])),
  /** Which row metadata to render; absent = all. */
  rowMeta: Schema.optional(
    Schema.Array(Schema.Literals(["due", "priority", "labels", "assignee"])),
  ),
  /** Only tasks in these statuses; absent/empty = all. */
  statusIds: Schema.optional(Schema.Array(Schema.String)),
  /** `week` = due within the next 7 days (incl. today). */
  due: Schema.optional(Schema.Literals(["any", "overdue", "week"])),
  /** FILTER, not data scoping: only tasks annotating that concept's records
   *  (task → record → conceptId, resolved via `resolveTaskSubjects`). */
  conceptId: Schema.optional(Schema.NullOr(Schema.String)),
})
const MembersWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("members"),
  showToolbar: Schema.optional(Schema.Boolean),
  /** Row metadata toggles (rows variant); absent = role + email. */
  fields: Schema.optional(Schema.Array(Schema.Literals(["role", "email", "joined"]))),
  sort: Schema.optional(Schema.Literals(["name", "role", "joined"])),
  /** Cap shown members, with a "view all" link; null/absent = all. */
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
})
const WelcomeWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("welcome"),
  /** "12 members · 87 events this week" line under the greeting. */
  showPulse: Schema.optional(Schema.Boolean),
  /** Curated quick links (same shape as Shortcuts items); absent/empty = none. */
  links: Schema.optional(Schema.Array(ShortcutItem)),
})
// Goal — a metric with a finish line: current value vs a manual target.
const GoalWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("goal"),
  conditions: Schema.Array(SidebarCondition),
  ...ConditionMatch,
  agg: Schema.Literals(["count", "sum", "avg"]),
  field: Schema.optional(Schema.NullOr(Schema.String)),
  /** Manual target number; null = not configured yet. */
  target: Schema.optional(Schema.NullOr(Schema.Number)),
  /** `reach` = progress toward >= target (quota); `stay` = keep <= target (budget). */
  direction: Schema.optional(Schema.Literals(["reach", "stay"])),
  showPercent: Schema.optional(Schema.Boolean),
})
// Shortcuts — hand-picked jump-off points; fully manual by design (no filters).
// (`ShortcutItem` is declared above the widget structs — Welcome reuses it.)
const ShortcutsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("shortcuts"),
  items: Schema.Array(ShortcutItem),
  /** Open URL targets in a new tab (internal targets always navigate in-app). */
  newTab: Schema.optional(Schema.Boolean),
})
// Note — free-form rich text on the canvas. The content is the same { doc, text }
// envelope as `RichTextEnvelope` (declared below; inlined here since the body is
// an opaque client-side document — the server never derives `text` for it).
const NoteWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("note"),
  content: Schema.optional(
    Schema.Struct({
      doc: Schema.Record(Schema.String, Opaque),
      text: Schema.String,
    }),
  ),
  appearance: Schema.optional(Schema.Literals(["plain", "info", "warn", "success"])),
  overflow: Schema.optional(Schema.Literals(["clip", "scroll"])),
})
// Kanban — record versions as cards in columns keyed by an enum field (renderer: P2).
const KanbanWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  ...RecordRelationScoped,
  type: Schema.Literal("kanban"),
  conditions: Schema.Array(SidebarCondition),
  ...ConditionMatch,
  /** Enum field id whose values become the columns. */
  groupBy: Schema.String,
  /** Field ids shown on each card; absent = name + first two scalars. */
  cardFields: Schema.optional(Schema.Array(Schema.String)),
  /** Off = read-only board (no drag-to-update). */
  dragToUpdate: Schema.optional(Schema.Boolean),
  /** Subset + order of enum values shown as columns; absent = all. */
  columns: Schema.optional(Schema.Array(Schema.String)),
  showEmptyColumns: Schema.optional(Schema.Boolean),
  /** Field id ordering cards within a column; absent = default order. */
  orderBy: Schema.optional(Schema.NullOr(Schema.String)),
  includeArchived: Schema.optional(Schema.Boolean),
  /** Open cards with this record-dashboard id (a 'record' dashboard of the card's
   *  concept); absent = that concept's default record view. */
  recordDashboardId: Schema.optional(Schema.NullOr(Schema.String)),
})
/** One calendar source: a concept's record versions plotted by a date field. */
const CalendarSource = Schema.Struct({
  conceptId: Schema.String,
  /** Date field id supplying each record version's position on the grid. */
  dateField: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  conditions: Schema.optional(Schema.Array(SidebarCondition)),
  ...ConditionMatch,
  /** Field id for the event label; absent = the record version's name/label. */
  labelField: Schema.optional(Schema.NullOr(Schema.String)),
})
// Calendar — record versions plotted by date, multi-concept overlay (renderer: P3).
const CalendarWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("calendar"),
  mode: Schema.Literals(["month", "week", "agenda"]),
  sources: Schema.Array(CalendarSource),
  /** Overlay org tasks by due date as an extra source. */
  includeTasks: Schema.optional(Schema.Boolean),
  /** Month-mode cell rendering: full event cells vs dots + count. */
  density: Schema.optional(Schema.Literals(["full", "dots"])),
})
// Timeline/Gantt — record versions as bars between two date fields (renderer: P3).
const GanttWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("gantt"),
  conditions: Schema.Array(SidebarCondition),
  ...ConditionMatch,
  scale: Schema.Literals(["day", "week", "month"]),
  /** Start date field id; a record version with no end renders a milestone. */
  startField: Schema.String,
  endField: Schema.optional(Schema.NullOr(Schema.String)),
  /** Enum/user field id for swimlane rows; absent = flat. */
  groupBy: Schema.optional(Schema.NullOr(Schema.String)),
  barLabelField: Schema.optional(Schema.NullOr(Schema.String)),
  /** Number field (0–100) filling the bar; absent = plain bars. */
  progressField: Schema.optional(Schema.NullOr(Schema.String)),
  showTodayLine: Schema.optional(Schema.Boolean),
  window: Schema.optional(Schema.Literals(["fit", "90d", "quarter"])),
})
// Files — uploads browsed at a scope (renderer: P4). Three scopes read files that
// belong to records; `widget` owns its own, attached to no record at all.
const FilesWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("files"),
  /** recordVersion = one record's files; concept = recent across its records;
   *  org = all; widget = this widget's own `bucketId` files (no record involved).
   *  `"instance"` accepted for one release to decode pre-rename rows. */
  scope: Schema.Literals(["recordVersion", "instance", "concept", "org", "widget"]),
  /** Record-version id for `scope: "recordVersion"` on a dashboard (no implicit
   *  context). */
  recordVersionId: Schema.optional(Schema.NullOr(Schema.String)),
  /** `scope: "recordVersion"` only — resolve the record from a single-record
   *  concept instead of pinning one `recordVersionId`. A boolean, not a second
   *  concept id: the concept is the one already in `conceptId`, so the two can't
   *  drift. */
  bindToConceptRecord: Schema.optional(Schema.Boolean),
  /** `scope: "widget"` only — the bucket owning this widget's files. Minted on
   *  switching to that scope; must be a fresh uuid, never a widget `id` (those
   *  repeat across dashboards, so two widgets would share one file set). */
  bucketId: Schema.optional(Schema.NullOr(Schema.String)),
  /** `scope: "widget"` only, default true: may an org-scope Files widget list
   *  this bucket? False keeps the files to this widget. Gates listing, not
   *  access — a direct download URL stays reachable by any member. */
  bucketShared: Schema.optional(Schema.Boolean),
  /** Off = read-only browse (no drop-zone). */
  allowUpload: Schema.optional(Schema.Boolean),
  sort: Schema.optional(Schema.Literals(["newest", "name", "size"])),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
  fileType: Schema.optional(Schema.Literals(["all", "image", "doc", "pdf", "other"])),
})
// Document — one record's rich text field, edited inline on the canvas. Bound to
// a specific record (`recordVersionId`) + a `richtext` field (`fieldId`);
// autosaves via `updateRecordVersion` (the server re-derives the envelope's
// `text`). `conceptId` is the field-picker's scope (the chosen record's
// concept), not a data filter.
const DocumentWidget = Schema.Struct({
  ...widgetBase,
  ...ConceptScoped,
  type: Schema.Literal("document"),
  recordVersionId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Resolve the record from `conceptId`'s single record instead of pinning one
   *  `recordVersionId`. `conceptId` is already the field picker's scope, so
   *  binding reuses it — one id, no drift between the record and the field
   *  list. */
  bindToConceptRecord: Schema.optional(Schema.Boolean),
  fieldId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Hide the field-name header above the editor. */
  hideLabel: Schema.optional(Schema.Boolean),
})

// ── record-scoped widgets ──────────────────────────────────────────────────────
// These render ONE panel of the CURRENT record and only make sense on a 'record'
// dashboard, where the record version is supplied by page context (not configured per
// widget). Each reuses an existing record version-detail panel. They carry NO
// `conceptId`/`recordVersionId` — the record is implicit; on a 'page' dashboard they
// show an "only on a record dashboard" empty state. (Document + Files cover the
// document/files panels already, auto-binding `recordVersionId` from record context.)
const RecordDetailsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-details"),
})
const RecordConnectionsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-connections"),
})
const RecordGraphWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-graph"),
})
const RecordLabelsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-labels"),
})
const RecordVersionsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-versions"),
})
const RecordNotesWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-notes"),
})
const RecordTasksWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-tasks"),
})
const RecordMentionsWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-mentions"),
})
const RecordActivityWidget = Schema.Struct({
  ...widgetBase,
  type: Schema.Literal("record-activity"),
})

export const DashboardWidget = Schema.Union([
  MetricWidget,
  ListWidget,
  BreakdownWidget,
  AttentionWidget,
  TrendWidget,
  ActivityWidget,
  AnalyticsWidget,
  TasksWidget,
  MembersWidget,
  WelcomeWidget,
  GoalWidget,
  ShortcutsWidget,
  NoteWidget,
  KanbanWidget,
  CalendarWidget,
  GanttWidget,
  FilesWidget,
  DocumentWidget,
  RecordDetailsWidget,
  RecordConnectionsWidget,
  RecordGraphWidget,
  RecordLabelsWidget,
  RecordVersionsWidget,
  RecordNotesWidget,
  RecordTasksWidget,
  RecordActivityWidget,
  RecordMentionsWidget,
])
export type DashboardWidget = typeof DashboardWidget.Type

// ── auto-layout tree ───────────────────────────────────────────────────────────
// A dashboard is a tree of nodes laid out like Figma auto-layout / CSS flexbox.
// A Group is an invisible container with a `direction` (row/col) that flows its
// children and hands them its own tile budget; nesting is allowed. A Widget is a
// leaf. Every node carries a `Dim` size per axis (`w`/`h`). The window is the
// root container (48×48 tiles). Resolved CLIENT-SIDE to flex CSS.

/** A group node — invisible structural container (discriminated by type:"group"
 *  against the widget `type`s). Recursive: children are nodes (widgets or groups).
 *  `display` picks how it presents its children: "flow" (default) lays them all
 *  out along `direction`; "tabs" shows one child at a time behind a tab bar (each
 *  child is a tab/panel). All tab fields are optional + ignored under "flow", so an
 *  older client decodes a tabs group as a plain flow group (graceful degradation). */
export interface DashboardGroup {
  readonly id: string
  readonly type: "group"
  readonly direction: "row" | "col"
  readonly display?: "flow" | "tabs" | undefined
  /** Optional name — shown in the Layers tree, and used as this node's tab title
   *  when its parent is a tabs group. */
  readonly label?: string | null | undefined
  /** Tabs only: the child id open by default (persisted). Falls back to the first
   *  child when absent/stale. */
  readonly active?: string | null | undefined
  /** Tabs only: which edge the tab bar sits on. Default "top". */
  readonly tabBar?: "top" | "bottom" | "left" | "right" | undefined
  readonly w?: typeof Dim.Type | undefined
  readonly h?: typeof Dim.Type | undefined
  readonly children: ReadonlyArray<DashboardNode>
}
export type DashboardNode = DashboardWidget | DashboardGroup

const DashboardGroup: Schema.Codec<DashboardGroup> = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("group"),
  direction: Schema.Literals(["row", "col"]),
  display: Schema.optional(Schema.Literals(["flow", "tabs"])),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  active: Schema.optional(Schema.NullOr(Schema.String)),
  tabBar: Schema.optional(Schema.Literals(["top", "bottom", "left", "right"])),
  w: Schema.optional(Dim),
  h: Schema.optional(Dim),
  children: Schema.Array(Schema.suspend((): Schema.Codec<DashboardNode> => DashboardNode)),
})
const DashboardNode: Schema.Codec<DashboardNode> = Schema.Union([DashboardWidget, DashboardGroup])

export const DashboardBody = Schema.Struct({
  /** Root container layout (the 48×48 window). New bodies set these. */
  direction: Schema.optional(Schema.Literals(["row", "col"])),
  children: Schema.optional(Schema.Array(DashboardNode)),
  /** LEGACY flat widget list — pre-auto-layout bodies; client migrates to a tree. */
  widgets: Schema.optional(Schema.Array(DashboardWidget)),
  cols: Schema.optional(Schema.Number),
  rowHeight: Schema.optional(Schema.Number),
})
export type DashboardBody = typeof DashboardBody.Type

/** A body in the auto-layout tree shape (`children` present). */
export type DashboardTreeBody = DashboardBody & {
  readonly direction: "row" | "col"
  readonly children: ReadonlyArray<DashboardNode>
}

/**
 * The ONE legacy→tree upgrade. A pre-auto-layout body (flat `widgets`, RGL
 * `cols`/`rowHeight`) becomes a `col` root holding every widget in order; a tree
 * body passes through. Pure + shared so the SPA (render/edit) and the CLI (edit)
 * can't disagree on what a legacy body means. Persisting the result is the
 * caller's job — this never writes.
 */
export const toTreeBody = (body: DashboardBody): DashboardTreeBody =>
  body.children !== undefined
    ? { ...body, direction: body.direction ?? "col", children: body.children }
    : { direction: "col", children: body.widgets ?? [] }

export const Dashboard = Schema.Struct({
  id: Schema.String,
  /** null = org-shared (any member); non-null = personal to that user. */
  ownerId: Schema.NullOr(Schema.String),
  name: Schema.String,
  icon: Schema.NullOr(Schema.String),
  position: Schema.Number,
  hidden: Schema.Boolean,
  body: DashboardBody,
  /** "page" (default/legacy) = free-standing canvas; "record" = a per-concept
   *  single-record version template. Optional for rollout: an older server omits it and
   *  the client treats it as "page". */
  kind: Schema.optional(Schema.Literals(["page", "record"])),
  /** The owning concept for a "record" dashboard; null for "page". Record
   *  dashboards are ordered by `position`; the first is what a bare reference
   *  opens (no default flag). */
  conceptId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Last-write etag for optimistic concurrency (see `updateDashboard.expectedUpdatedAt`).
   *  Optional for rollout: an older server omits it, leaving the guard inactive. */
  updatedAt: Schema.optional(Schema.DateFromString),
})
export type Dashboard = typeof Dashboard.Type

// ── annotation layer (notes / tasks / statuses / custom-field defs) ────────────
// Notes/tasks hang off a record (`subjectId` = records.id) or off nothing
// (org-level task). `customFields` is the open bag keyed by AnnotationField id.

export const AnnotationType = Schema.Literals(["note", "task"])
export type AnnotationType = typeof AnnotationType.Type

/** `done` = completed (sets `completedAt`); `cancelled` = closed without
 *  completing (never sets it). */
export const TaskStatusCategory = Schema.Literals(["todo", "active", "done", "cancelled"])
export type TaskStatusCategory = typeof TaskStatusCategory.Type

/** A rich-text value: ProseMirror doc + server-derived plain text (the same
 *  envelope record version `richtext` fields use; the server re-derives `text`). */
export const RichTextEnvelope = Schema.Struct({
  doc: Schema.Record(Schema.String, Opaque),
  text: Schema.String,
})
export type RichTextEnvelope = typeof RichTextEnvelope.Type

/** A per-org configurable task priority (no semantics beyond position order;
 *  a new task starts with NO priority). */
export const TaskPriority = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  position: Schema.Number,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type TaskPriority = typeof TaskPriority.Type

/** A per-org configurable task status. `category` carries completion semantics. */
export const TaskStatus = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  category: TaskStatusCategory,
  isDefault: Schema.Boolean,
  position: Schema.Number,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type TaskStatus = typeof TaskStatus.Type

/** A custom-field definition for the annotation layer (scoped by annotationType). */
export const AnnotationField = Schema.Struct({
  id: Schema.String,
  annotationType: AnnotationType,
  name: Schema.String,
  kind: FieldKind,
  config: FieldConfig,
  icon: Schema.NullOr(Schema.String),
  position: Schema.Number,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type AnnotationField = typeof AnnotationField.Type

export const Note = Schema.Struct({
  id: Schema.String,
  /** Annotated record (records.id); null = org-level. */
  subjectId: Schema.NullOr(Schema.String),
  body: Schema.String,
  createdBy: Schema.NullOr(Schema.String),
  customFields: State,
  version: Schema.Number,
  createdAt: Schema.DateFromString,
  updatedAt: Schema.DateFromString,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type Note = typeof Note.Type

export const Task = Schema.Struct({
  id: Schema.String,
  /** Annotated record (records.id); null = org-level / standalone. */
  subjectId: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** Rich-text description; null = none. */
  description: Schema.NullOr(RichTextEnvelope),
  statusId: Schema.NullOr(Schema.String),
  /** Priority (task_priorities.id); null = no priority. */
  priorityId: Schema.NullOr(Schema.String),
  /** This task's own label ids (org label vocabulary, orphan-tolerant). */
  labelIds: Schema.Array(Schema.String),
  assignee: Schema.NullOr(Schema.String),
  /** ISO date string or null. */
  dueAt: Schema.NullOr(Schema.String),
  /** Hidden from "open" lists until this passes (ISO string); read-time check. */
  snoozedUntil: Schema.NullOr(Schema.String),
  /** Blocked marker; non-null = blocked (with optional reason + blocking task). */
  blockedAt: Schema.NullOr(Schema.DateFromString),
  blockedReason: Schema.NullOr(Schema.String),
  blockedByTaskId: Schema.NullOr(Schema.String),
  /** Set on entering the `done` category, cleared on leaving; `cancelled` never sets it. */
  completedAt: Schema.NullOr(Schema.DateFromString),
  createdBy: Schema.NullOr(Schema.String),
  customFields: State,
  version: Schema.Number,
  createdAt: Schema.DateFromString,
  updatedAt: Schema.DateFromString,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type Task = typeof Task.Type

/** A task's annotated record resolved for display (global Tasks page): the record's
 *  head version to route to, plus a server-resolved label (record version state is
 *  keyed by field id, which the client can't resolve without that concept's
 *  field defs — same reasoning as `RelatedRecord.label`). */
export const TaskSubjectRef = Schema.Struct({
  subjectId: Schema.String,
  /** Routable head version (latest published, else newest version); null = record gone. */
  recordVersionId: Schema.NullOr(Schema.String),
  label: Schema.String,
  conceptId: Schema.NullOr(Schema.String),
})
export type TaskSubjectRef = typeof TaskSubjectRef.Type

/** A record of a concept shown in the task list (see `TaskSource`): open, and
 *  assigned to the caller. Read-only here — it opens as its record. */
export const TaskRecord = Schema.Struct({
  recordId: Schema.String,
  /** Routable head version. */
  recordVersionId: Schema.String,
  conceptId: Schema.String,
  conceptName: Schema.String,
  conceptIcon: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** The status field's value, or null. */
  status: Schema.NullOr(Schema.String),
  /** The due field's value (ISO date), or null. */
  dueAt: Schema.NullOr(Schema.String),
})
export type TaskRecord = typeof TaskRecord.Type

// ── integrations: synced objects ─────────────────────────────────────────────────
// One "synced object" = one binding: a connection's remote object type (Zero
// companies, Linear issues, a member's calendar events) syncing into a concept.

export const SyncMode = Schema.Literals(["one_way", "two_way"])
export type SyncMode = typeof SyncMode.Type
export const SyncScopeMode = Schema.Literals(["all", "selected", "newest"])
export type SyncScopeMode = typeof SyncScopeMode.Type

export const SyncBinding = Schema.Struct({
  id: Schema.String,
  connector: Schema.String,
  connectorLabel: Schema.String,
  objectType: Schema.String,
  conceptId: Schema.NullOr(Schema.String),
  conceptName: Schema.NullOr(Schema.String),
  mode: SyncMode,
  canTwoWay: Schema.Boolean,
  /** Off until someone enables it — nothing is imported before. */
  enabled: Schema.Boolean,
  /** A reset is still deleting what this object imported. */
  resetting: Schema.Boolean,
  /** The caller's own connection (each member's Google calendar is theirs). */
  mine: Schema.Boolean,
  ownerName: Schema.NullOr(Schema.String),
  lastSyncAt: Schema.NullOr(Schema.String),
  lastFullSyncAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  pendingRecords: Schema.Number,
  openConflicts: Schema.Number,
})
export type SyncBinding = typeof SyncBinding.Type

/** Where a synced object lands, and what it could land in. */
export const SyncMapping = Schema.Struct({
  bindingId: Schema.String,
  connectorLabel: Schema.String,
  objectType: Schema.String,
  defaultConceptName: Schema.String,
  /** null = the connector's own concept. */
  conceptId: Schema.NullOr(Schema.String),
  /** Target field id → source property key. */
  fieldMap: Schema.Record(Schema.String, Schema.String),
  matchKey: Schema.NullOr(Schema.String),
  /** false until someone chose where this object is imported. */
  configured: Schema.Boolean,
  enabled: Schema.Boolean,
  source: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      kind: Schema.String,
      options: Schema.NullOr(Schema.Array(Schema.String)),
      writable: Schema.Boolean,
    }),
  ),
  concepts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      fields: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          kind: Schema.String,
          /** Source keys this field may receive. */
          accepts: Schema.Array(Schema.String),
          required: Schema.Boolean,
        }),
      ),
    }),
  ),
})
export type SyncMapping = typeof SyncMapping.Type

export const SyncMappingInput = {
  /** null = the connector's own concept. */
  conceptId: Schema.NullOr(Schema.String),
  /** Target field id → source property key. */
  fieldMap: Schema.Record(Schema.String, Schema.String),
  /** A property whose value links existing records instead of duplicating them. */
  matchKey: Schema.NullOr(Schema.String),
}

export const SyncPreviewRow = Schema.Struct({
  externalId: Schema.String,
  label: Schema.String,
  values: Schema.Array(Schema.Struct({ field: Schema.String, value: Opaque })),
  linked: Schema.Boolean,
  /** The existing record the match key would link it to. */
  matches: Schema.NullOr(Schema.String),
})
export type SyncPreviewRow = typeof SyncPreviewRow.Type

/** Which remote objects a synced object brings in. */
export const SyncScope = Schema.Struct({
  mode: SyncScopeMode,
  /** "newest": how many of the most recently updated stay in sync. */
  limit: Schema.NullOr(Schema.Number),
  canBrowse: Schema.Boolean,
  imported: Schema.Number,
  picks: Schema.Array(
    Schema.Struct({
      externalId: Schema.String,
      label: Schema.String,
      included: Schema.Boolean,
      linked: Schema.Boolean,
    }),
  ),
})
export type SyncScope = typeof SyncScope.Type

export const SyncRemoteItem = Schema.Struct({
  externalId: Schema.String,
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  linked: Schema.Boolean,
  /** true included, false excluded, null no pick. */
  pick: Schema.NullOr(Schema.Boolean),
})
export type SyncRemoteItem = typeof SyncRemoteItem.Type

export const SyncPickChange = Schema.Struct({
  externalId: Schema.String,
  label: Schema.optional(Schema.NullOr(Schema.String)),
  /** include = pick it; exclude = never sync it; clear = follow the scope. */
  state: Schema.Literals(["include", "exclude", "clear"]),
})
export type SyncPickChange = typeof SyncPickChange.Type

/** A field both sides changed (or an edit to an object deleted upstream). */
export const SyncConflict = Schema.Struct({
  id: Schema.String,
  recordId: Schema.String,
  kind: Schema.Literals(["field", "deleted"]),
  fieldId: Schema.NullOr(Schema.String),
  localValue: Opaque,
  remoteValue: Opaque,
  baseValue: Opaque,
  createdAt: Schema.String,
  connector: Schema.String,
  conceptId: Schema.NullOr(Schema.String),
  conceptName: Schema.NullOr(Schema.String),
  fieldName: Schema.NullOr(Schema.String),
  recordTitle: Schema.NullOr(Schema.String),
})
export type SyncConflict = typeof SyncConflict.Type

export const RecordSyncState = Schema.Struct({
  pendingFieldIds: Schema.Array(Schema.String),
  pendingCreate: Schema.Boolean,
  conflicts: Schema.Array(SyncConflict),
  /** The synced objects this record comes from right now. */
  syncedFrom: Schema.Array(
    Schema.Struct({
      bindingId: Schema.String,
      connector: Schema.String,
      connectorLabel: Schema.String,
      objectType: Schema.String,
    }),
  ),
})
export type RecordSyncState = typeof RecordSyncState.Type

export const FailedSyncJob = Schema.Struct({
  id: Schema.Number,
  kind: Schema.String,
  payload: Opaque,
  attempts: Schema.Number,
  lastError: Schema.NullOr(Schema.String),
  finishedAt: Schema.NullOr(Schema.String),
})
export type FailedSyncJob = typeof FailedSyncJob.Type

// ── integrations: Zero ───────────────────────────────────────────────────────────

export const ZeroStatus = Schema.Struct({
  connected: Schema.Boolean,
  workspaceName: Schema.NullOr(Schema.String),
  lastSyncAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
})
export type ZeroStatus = typeof ZeroStatus.Type

/** Connecting either succeeds, or — the key sees several workspaces and none was
 *  named — asks which one (call again with `workspaceId`). */
export const ZeroConnectResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("connected"), status: ZeroStatus }),
  Schema.Struct({
    kind: Schema.Literal("chooseWorkspace"),
    workspaces: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  }),
])
export type ZeroConnectResult = typeof ZeroConnectResult.Type

// ── integrations: other providers ────────────────────────────────────────────────
// Every status carries `configured` (false = the deployment lacks the provider's
// server credentials, so connecting cannot start) and `connected`.

const NullStr = Schema.NullOr(Schema.String)

export const LinearStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  viewerId: NullStr,
  viewerName: NullStr,
  lastSyncAt: NullStr,
  lastError: NullStr,
  /** Paste into Linear's webhook config. */
  webhookUrl: NullStr,
  /** A signing secret is stored (required to accept webhooks). */
  webhookConfigured: Schema.Boolean,
})
export type LinearStatus = typeof LinearStatus.Type

export const PosthogRegion = Schema.Literals(["us", "eu", "custom"])
export type PosthogRegion = typeof PosthogRegion.Type

export const PosthogStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  host: NullStr,
  region: Schema.NullOr(PosthogRegion),
  projectId: NullStr,
  projectName: NullStr,
  lastSyncAt: NullStr,
  lastError: NullStr,
  webhookUrl: NullStr,
  /** Send `webhookToken` as this header. */
  webhookTokenHeader: Schema.String,
  /** Admin-only; null for members. */
  webhookToken: NullStr,
})
export type PosthogStatus = typeof PosthogStatus.Type

export const ApolloStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  lastValidatedAt: NullStr,
  lastError: NullStr,
  /** Apollo enrichment keys a field can be mapped from. */
  enrichmentFields: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
})
export type ApolloStatus = typeof ApolloStatus.Type

export const ClayStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  /** Paste into Clay's HTTP API column. */
  callbackUrl: NullStr,
  /** Send `callbackSecret` as this header. */
  callbackSecretHeader: Schema.String,
  /** Admin-only; null for members. */
  callbackSecret: NullStr,
  hasTableWebhook: Schema.Boolean,
  hasApiKey: Schema.Boolean,
  newRowConceptId: NullStr,
  newRowAutoCreate: Schema.Boolean,
  lastValidatedAt: NullStr,
  lastError: NullStr,
})
export type ClayStatus = typeof ClayStatus.Type

/** The caller's own Google account (each member connects their own). */
export const GoogleStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  email: NullStr,
  scopes: Schema.Array(Schema.String),
  lastSyncAt: NullStr,
  lastError: NullStr,
  calendarWatchExpiresAt: NullStr,
})
export type GoogleStatus = typeof GoogleStatus.Type

export const SlackStatus = Schema.Struct({
  configured: Schema.Boolean,
  /** The org's bot install. */
  connected: Schema.Boolean,
  teamId: NullStr,
  teamName: NullStr,
  botUserId: NullStr,
  scopes: Schema.Array(Schema.String),
  lastSyncAt: NullStr,
  lastError: NullStr,
  /** Inbound URLs to paste into the Slack app config. */
  eventsUrl: NullStr,
  commandsUrl: NullStr,
  interactivityUrl: NullStr,
  /** The caller's own (user-token) connection, layered on the bot. */
  user: Schema.Struct({
    connected: Schema.Boolean,
    slackUserId: NullStr,
    slackUserName: NullStr,
    scopes: Schema.Array(Schema.String),
  }),
})
export type SlackStatus = typeof SlackStatus.Type

/** Where to send the browser to finish an OAuth connect (as the same user). */
export const OAuthStart = Schema.Struct({ url: Schema.String })
export type OAuthStart = typeof OAuthStart.Type

/** The per-org integration toggles. */
export const IntegrationSettings = Schema.Struct({
  googleWatchEnabled: Schema.Boolean,
  slackSyncEnabled: Schema.Boolean,
  posthogSyncEnabled: Schema.Boolean,
  apolloEnrichCacheEnabled: Schema.Boolean,
  apolloEnrichCacheTtlDays: Schema.Number,
  analyticsCacheTtlMs: Schema.Number,
})
export type IntegrationSettings = typeof IntegrationSettings.Type

/** null wherever the org inherits the deployment default. */
export const IntegrationOverrides = Schema.Struct({
  googleWatchEnabled: Schema.NullOr(Schema.Boolean),
  slackSyncEnabled: Schema.NullOr(Schema.Boolean),
  posthogSyncEnabled: Schema.NullOr(Schema.Boolean),
  apolloEnrichCacheEnabled: Schema.NullOr(Schema.Boolean),
  apolloEnrichCacheTtlDays: Schema.NullOr(Schema.Number),
  analyticsCacheTtlMs: Schema.NullOr(Schema.Number),
})
export type IntegrationOverrides = typeof IntegrationOverrides.Type

export const CapabilityIntegration = Schema.Literals(["google", "slack"])
export type CapabilityIntegration = typeof CapabilityIntegration.Type

export const CapabilityInfo = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  /** Reads other people's data or acts as the user; off unless an admin opts in. */
  sensitive: Schema.Boolean,
  defaultEnabled: Schema.Boolean,
  implies: Schema.Array(Schema.String),
})
export type CapabilityInfo = typeof CapabilityInfo.Type

export const CapabilityStatus = Schema.Struct({
  catalog: Schema.Struct({
    google: Schema.Array(CapabilityInfo),
    slack: Schema.Array(CapabilityInfo),
  }),
  effective: Schema.Struct({
    google: Schema.Array(Schema.String),
    slack: Schema.Array(Schema.String),
  }),
  overrides: Schema.Struct({
    google: Schema.optional(Schema.Array(Schema.String)),
    slack: Schema.optional(Schema.Array(Schema.String)),
  }),
})
export type CapabilityStatus = typeof CapabilityStatus.Type

export const IntegrationSettingsState = Schema.Struct({
  effective: IntegrationSettings,
  overrides: IntegrationOverrides,
  defaults: IntegrationSettings,
  capabilities: CapabilityStatus,
  canEdit: Schema.Boolean,
})
export type IntegrationSettingsState = typeof IntegrationSettingsState.Type

/** A partial patch: a key set to null returns it to the deployment default. */
export const IntegrationSettingsPatch = Schema.Struct({
  googleWatchEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  slackSyncEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  posthogSyncEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  apolloEnrichCacheEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  apolloEnrichCacheTtlDays: Schema.optional(Schema.NullOr(Schema.Number)),
  analyticsCacheTtlMs: Schema.optional(Schema.NullOr(Schema.Number)),
  /** `{ google: [...] }` replaces that selection; null resets it. */
  capabilities: Schema.optional(
    Schema.Struct({
      google: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      slack: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    }),
  ),
})
export type IntegrationSettingsPatch = typeof IntegrationSettingsPatch.Type

// ── @ mentions ──────────────────────────────────────────────────────────────────

/** What an `@` mention can point at. Mirrored by `engine/domain/mentions.ts` and
 *  the web client's `lib/mentionKinds.tsx`. */
export const MentionKind = Schema.Literals([
  "record",
  "person",
  "page",
  "concept",
  "dashboard",
  "file",
])
export type MentionKind = typeof MentionKind.Type

/** One mention, as stored in the document: the three node attrs. */
export const MentionTarget = Schema.Struct({
  kind: MentionKind,
  targetId: Schema.String,
})
export type MentionTarget = typeof MentionTarget.Type

/**
 * A mention resolved for display.
 *
 * `href: null` is THE enforcement signal — it means "not reachable by you",
 * covering both "you may not read this" and "this has no page", deliberately
 * indistinguishably. Naming which applies would confirm that a record exists in a
 * concept the reader is barred from, the same existence oracle restricted reads
 * avoid by failing as NotFound rather than 403. A null href renders as inert text.
 *
 * `label: null` means "keep the label already in the document". Unlike
 * `TaskSubjectRef`, this never substitutes an "(unavailable)" sentinel: a task row
 * must show something, whereas a mention already has the author's own prose in
 * place — replacing it with a sentinel would ANNOUNCE the restriction rather than
 * pass over it.
 *
 * `page` is resolved CLIENT-side (see `lib/mentionKinds.tsx`): `GLOBAL_NAV` is a
 * static nav table with no permission dimension, and the server has no business
 * owning a copy of it. Those refs come back all-null by design — do not "fix" it.
 *
 * The response is NOT positionally aligned with the request: it is deduped by
 * (kind, targetId), so callers must join on those rather than by index.
 */
export const MentionRef = Schema.Struct({
  kind: MentionKind,
  targetId: Schema.String,
  href: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
  /** Secondary text (concept name, "personal", a file's type). Null when unresolvable. */
  subtitle: Schema.NullOr(Schema.String),
  /** Emoji or `lucide:Name`, the `ConceptIcon` vocabulary. */
  icon: Schema.NullOr(Schema.String),
})
export type MentionRef = typeof MentionRef.Type

/**
 * One inbound mention of a record: a document that references it.
 *
 * Unreachable sources are DROPPED from the list, not degraded to a placeholder —
 * the OPPOSITE of how an inline mention behaves, and deliberately so. An inline
 * mention cannot be dropped: its label is already in prose the reader can see, so
 * hiding it would achieve nothing. A backlink has no such prior exposure, and a
 * "(unavailable) mentions this record" row would newly confirm that a document the
 * reader may not open references this one. Same rule the relation resolver applies
 * to unreadable targets. Do not "fix" the inconsistency — it is the point.
 */
export const BacklinkRef = Schema.Struct({
  /** Which rich-text home the mention was written in. */
  source: Schema.Literals(["record", "task"]),
  /** Where to go. Null for a task, which has no deep link yet. */
  href: Schema.NullOr(Schema.String),
  label: Schema.String,
  /** The richtext field's name ("Summary"); null for a task description. */
  fieldName: Schema.NullOr(Schema.String),
  conceptName: Schema.NullOr(Schema.String),
})
export type BacklinkRef = typeof BacklinkRef.Type

// ── member deactivation ─────────────────────────────────────────────────────────
// Deactivation is the member analogue of archive — a restorable marker that
// blocks org access and hides the user from pickers.

// A member's record version-detail layout prefs (`RecordViewTile`/`RecordViewLayout`
// are defined above, by `Concept.recordView`): which preset view to render, as
// a global default plus per-concept overrides keyed by concept id. View keys name
// client-defined presets (resolved client-side; unknown keys fall back). A concept
// override may also be "custom", backed by a user-edited tile layout in
// `customByConcept` — content keys are opaque strings (the client drops unknowns).

// Traversal + render settings for the relationship-graph tile content. Stored
// opaquely like the rest of the prefs body; the client clamps/falls back on
// values it doesn't recognise (e.g. an unknown layout key from a newer build).
export const RecordGraphConfig = Schema.Struct({
  /** Relation field ids the walk may follow; null = all. */
  fieldIds: Schema.NullOr(Schema.Array(Schema.String)),
  /** Max hops from the viewed record version. */
  depth: Schema.Number,
  /** Client-defined layout key (e.g. "dagre-tb"). */
  layout: Schema.String,
})
export type RecordGraphConfig = typeof RecordGraphConfig.Type

export const RecordViewPrefsBody = Schema.Struct({
  defaultView: Schema.NullOr(Schema.String),
  byConcept: Schema.Record(Schema.String, Schema.String),
  customByConcept: Schema.Record(Schema.String, RecordViewLayout),
  /** Graph-tile settings keyed by concept id; optional — pre-existing rows lack it. */
  graphByConcept: Schema.optional(Schema.Record(Schema.String, RecordGraphConfig)),
})
export type RecordViewPrefsBody = typeof RecordViewPrefsBody.Type

export const RecordViewPrefs = Schema.Struct({
  userId: Schema.String,
  body: RecordViewPrefsBody,
})
export type RecordViewPrefs = typeof RecordViewPrefs.Type

/** ISO 4217-shaped currency code: three upper-case letters. */
export const CurrencyCode = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))

/** Org-wide data defaults. NULL = not set. `defaultCurrency` is what a money
 *  value takes when its writer names no currency; unset means a bare amount is
 *  refused rather than guessed. */
export const OrgSettings = Schema.Struct({
  defaultCurrency: Schema.NullOr(CurrencyCode),
})
export type OrgSettings = typeof OrgSettings.Type

export const DeactivatedMember = Schema.Struct({
  userId: Schema.String,
  deactivatedAt: Schema.DateFromString,
})
export type DeactivatedMember = typeof DeactivatedMember.Type

// ── automations ────────────────────────────────────────────────────────────────
// "when X, if Y, then Z". `trigger` and `actions` are validated documents, and
// the union is APPEND-ONLY exactly like the widget union above: add new kinds at
// the END, never reshape an existing one, because persisted rows must keep
// parsing on an older build. Concepts/fields/labels are referenced by id.

export const AutomationTrigger = Schema.Struct({
  kind: Schema.Literals([
    "record.created",
    "record.changed",
    "record.archived",
    "version.published",
    "record.band.changed",
    "task.created",
    "task.status.changed",
    "schedule",
  ]),
  /** Restrict to one concept (record.* + task.created); absent = any. */
  conceptId: Schema.optional(Schema.NullOr(Schema.String)),
  /** `record.changed`: fire only when THIS field is in the patch.
   *  `record.band.changed`: which computed field's band moved. */
  fieldId: Schema.optional(Schema.NullOr(Schema.String)),
  /** `record.band.changed`: the destination band. */
  band: Schema.optional(Schema.NullOr(Schema.String)),
  /** `task.status.changed`: the destination status id. */
  statusId: Schema.optional(Schema.NullOr(Schema.String)),
  /** `schedule` cadence + when. `day` is capped at 28 so every month has it. */
  every: Schema.optional(Schema.Literals(["day", "week", "month"])),
  hour: Schema.optional(Schema.Number),
  weekday: Schema.optional(Schema.Number),
  day: Schema.optional(Schema.Number),
})
export type AutomationTrigger = typeof AutomationTrigger.Type

const SetFieldAction = Schema.Struct({
  kind: Schema.Literal("setField"),
  fieldId: Schema.String,
  /** REQUIRED key: `null` clears, never `undefined` (see `SidebarCondition.value`). */
  value: Opaque,
})
const AddLabelAction = Schema.Struct({
  kind: Schema.Literal("addLabel"),
  labelId: Schema.String,
})
const RemoveLabelAction = Schema.Struct({
  kind: Schema.Literal("removeLabel"),
  labelId: Schema.String,
})
const CreateTaskAction = Schema.Struct({
  kind: Schema.Literal("createTask"),
  title: Schema.String,
  assignee: Schema.optional(Schema.NullOr(Schema.String)),
  statusId: Schema.optional(Schema.NullOr(Schema.String)),
  priorityId: Schema.optional(Schema.NullOr(Schema.String)),
  labelIds: Schema.optional(Schema.Array(Schema.String)),
  /** Days from the run to the due date; absent = no due date. */
  dueInDays: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Hang it off the trigger record (default) vs org-level. */
  onRecord: Schema.optional(Schema.Boolean),
})
const CreateRecordAction = Schema.Struct({
  kind: Schema.Literal("createRecord"),
  conceptId: Schema.String,
  fields: Schema.Record(Schema.String, Opaque),
})
/** Archive, never purge: an automation may only do reversible things. */
const ArchiveRecordAction = Schema.Struct({
  kind: Schema.Literal("archiveRecord"),
})
const NotifySlackAction = Schema.Struct({
  kind: Schema.Literal("notifySlack"),
  channel: Schema.String,
  text: Schema.String,
})
const WebhookAction = Schema.Struct({
  kind: Schema.Literal("webhook"),
  url: Schema.String,
  body: Schema.optional(Schema.Record(Schema.String, Opaque)),
})

// ── Slack ────────────────────────────────────────────────────────────────────
const SlackThreadReplyAction = Schema.Struct({
  kind: Schema.Literal("slack.postThreadReply"),
  channel: Schema.String,
  threadTs: Schema.String,
  text: Schema.String,
})
const SlackBlocksAction = Schema.Struct({
  kind: Schema.Literal("slack.postBlocks"),
  channel: Schema.String,
  /** Raw Block Kit JSON; validated at the write boundary, not by the schema. */
  blocks: Schema.String,
  text: Schema.String,
})
const SlackDmAction = Schema.Struct({
  kind: Schema.Literal("slack.dmUser"),
  slackUserId: Schema.String,
  text: Schema.String,
})
const SlackReactionAction = Schema.Struct({
  kind: Schema.Literal("slack.addReaction"),
  channel: Schema.String,
  ts: Schema.String,
  name: Schema.String,
})

// ── Linear ───────────────────────────────────────────────────────────────────
const LinearUpdateIssueAction = Schema.Struct({
  kind: Schema.Literal("linear.updateIssue"),
  input: Schema.Record(Schema.String, Opaque),
})
const LinearCloseIssueAction = Schema.Struct({ kind: Schema.Literal("linear.closeIssue") })
const LinearCommentAction = Schema.Struct({
  kind: Schema.Literal("linear.comment"),
  body: Schema.String,
})
const LinearAssignAction = Schema.Struct({
  kind: Schema.Literal("linear.assign"),
  email: Schema.String,
})
const LinearCreateIssueAction = Schema.Struct({
  kind: Schema.Literal("linear.createIssue"),
  teamId: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
})

export const AutomationAction = Schema.Union([
  SetFieldAction,
  AddLabelAction,
  RemoveLabelAction,
  CreateTaskAction,
  CreateRecordAction,
  ArchiveRecordAction,
  NotifySlackAction,
  WebhookAction,
  SlackThreadReplyAction,
  SlackBlocksAction,
  SlackDmAction,
  SlackReactionAction,
  LinearUpdateIssueAction,
  LinearCloseIssueAction,
  LinearCommentAction,
  LinearAssignAction,
  LinearCreateIssueAction,
])
export type AutomationAction = typeof AutomationAction.Type

export const Automation = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  enabled: Schema.Boolean,
  trigger: AutomationTrigger,
  conditions: Schema.Array(SidebarCondition),
  match: Schema.Literals(["all", "any"]),
  actions: Schema.Array(AutomationAction),
  nextRunAt: Schema.NullOr(Schema.DateFromString),
  lastRunAt: Schema.NullOr(Schema.DateFromString),
  runCount: Schema.Number,
  /** Non-null ⇒ the automation paused ITSELF (rate cap). */
  pausedReason: Schema.NullOr(Schema.String),
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.DateFromString,
  updatedAt: Schema.DateFromString,
  archivedAt: Schema.NullOr(Schema.DateFromString),
})
export type Automation = typeof Automation.Type

export const AutomationRun = Schema.Struct({
  id: Schema.String,
  automationId: Schema.String,
  eventId: Schema.NullOr(Schema.Number),
  subjectId: Schema.NullOr(Schema.String),
  status: Schema.Literals(["ok", "skipped", "failed"]),
  detail: Schema.Struct({
    reason: Schema.optional(Schema.String),
    actions: Schema.optional(
      Schema.Array(
        Schema.Struct({
          kind: Schema.String,
          ok: Schema.Boolean,
          note: Schema.optional(Schema.String),
        }),
      ),
    ),
    failedAt: Schema.optional(Schema.Number),
    error: Schema.optional(Schema.String),
  }),
  startedAt: Schema.DateFromString,
  finishedAt: Schema.NullOr(Schema.DateFromString),
})
export type AutomationRun = typeof AutomationRun.Type

/** What a dry run reports — what WOULD happen, having written nothing. */
export const AutomationDryRun = Schema.Struct({
  matched: Schema.Number,
  scanned: Schema.Number,
  samples: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  /** Set when the preview is inherently partial (e.g. transition conditions). */
  note: Schema.NullOr(Schema.String),
})
export type AutomationDryRun = typeof AutomationDryRun.Type

/** One serializable error for the whole API; `code` mirrors the old HTTP codes. */
export class RpcError extends Schema.TaggedError<RpcError>()("RpcError", {
  code: Schema.String,
  message: Schema.String,
  status: Schema.Number,
}) {}

const Fields = Schema.Record(Schema.String, Opaque)

// ── procedures ────────────────────────────────────────────────────────────────

/** The resource kinds an access rule can target. Mirrors `AccessResourceType` in
 *  engine/domain/access.ts — kept as a literal union so the wire rejects unknowns. */
export const AccessResourceType = Schema.Literals([
  "org",
  "concept",
  "record",
  "dashboard",
  "view",
  "automation",
  "task",
  "note",
  "member",
  "role",
])
export type AccessResourceType = typeof AccessResourceType.Type

/**
 * `resourceType` as it appears on a rule the server SENDS.
 *
 * Deliberately looser than `AccessResourceType`, which stays a closed literal for
 * INPUTS — a client must never invent a resource type, and the strict union is what
 * rejects a typo at the boundary.
 *
 * On the way out the strictness is actively harmful: Schema validates the whole
 * response, so ONE row with a value this client doesn't know (a newer server, or a
 * hand-written row) makes the ENTIRE rule list fail to decode. Observed: a single
 * unrecognised type turned a role's twelve rules into "No rules yet", which reads as
 * "this role grants nothing" — the most dangerous possible lie for a permissions
 * screen. The UI groups anything it can't name under "Other" instead.
 */
export const AccessResourceTypeOut = Schema.String

/** A grantable action. There is no wildcard anywhere any more — not on the wire and
 *  not in the engine — so a rule is exactly the actions it names. `share` is gone
 *  with it: nothing ever decided it. */
export const AccessActionName = Schema.Literals([
  "view",
  "create",
  "edit",
  "archive",
  "delete",
  "configure",
])
export type AccessActionName = typeof AccessActionName.Type

/** A condition narrowing a rule to a subset of records. Mirrors `AccessCondition`
 *  in engine/domain/access.ts. Every variant must compile to SQL, which is why the
 *  set is small and closed — see the note there. */
export const AccessCondition = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("actorIs"), who: Schema.Literal("creator") }),
  Schema.Struct({ kind: Schema.Literal("fieldIs"), fieldId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("where"),
    state: Schema.Record(Schema.String, Opaque),
  }),
])
export type AccessCondition = Schema.Schema.Type<typeof AccessCondition>

/** Which category a role lives in, and therefore who may hold it. */
export const AccessRoleKind = Schema.Literals(["user", "automation"])
export type AccessRoleKind = Schema.Schema.Type<typeof AccessRoleKind>

/** A role: a named, reusable bag of rules. `key` non-null = a seeded managed one. */
export const AccessRole = Schema.Struct({
  id: Schema.String,
  key: Schema.NullOr(Schema.String),
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  /** Seeded by us, so delete is refused — `active: false` is how one is turned off.
   *  Its rules, name and switches all stay editable. */
  managed: Schema.Boolean,
  /** People vs automations. Fixed at creation; assignment refuses a mismatch. */
  kind: AccessRoleKind,
  /** New actors of this kind receive it. Any number of roles may carry it. */
  autoAssign: Schema.Boolean,
  /** False ⇒ grants nothing to anyone and is not handed out; assignments are kept,
   *  so reactivating restores exactly what was there. */
  active: Schema.Boolean,
  position: Schema.Number,
  /** The role this one inherits from — null for none. Set via `updateRole`;
   *  `updateRole`'s guards refuse a cycle, a kind mismatch, or a personal role
   *  as the target. */
  basedOn: Schema.NullOr(Schema.String),
})
export type AccessRole = Schema.Schema.Type<typeof AccessRole>

/** One rule on a role, as the role editor lists them. */
export const AccessRule = Schema.Struct({
  id: Schema.String,
  effect: Schema.Literals(["allow", "deny"]),
  actions: Schema.Array(Schema.String),
  resourceType: AccessResourceTypeOut,
  resourceId: Schema.NullOr(Schema.String),
  conceptId: Schema.NullOr(Schema.String),
  condition: Schema.NullOr(AccessCondition),
})
export type AccessRule = Schema.Schema.Type<typeof AccessRule>

/** What one member can do, resolved — the effective-access report. */
export const EffectiveAccess = Schema.Struct({
  userId: Schema.String,
  roles: Schema.Array(AccessRole),
  /** Every rule that applies, with the role — and now the LAYER — it came from.
   *  `viaRoleId` is null for a Layer 0 rule (see `layerLabel`); every other row now
   *  has one, since shares are gone. */
  rules: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      viaRoleId: Schema.NullOr(Schema.String),
      viaRoleName: Schema.NullOr(Schema.String),
      /** The precedence tier this rule resolves at (`AccessRule.precedence`) — lower
       *  wins outright over higher. Same number across every rule of one held role. */
      precedence: Schema.Number,
      /** "Owner" / "Personal overrides" / the role's own name — the human label for
       *  this rule's tier, computed once server-side so the client never re-derives
       *  the precedence-0/-1 special cases itself. */
      layerLabel: Schema.String,
      effect: Schema.Literals(["allow", "deny"]),
      actions: Schema.Array(Schema.String),
      resourceType: AccessResourceTypeOut,
      resourceId: Schema.NullOr(Schema.String),
      condition: Schema.NullOr(AccessCondition),
    }),
  ),
})
export type EffectiveAccess = Schema.Schema.Type<typeof EffectiveAccess>

/** One tier of an `explainAccess` trace. Mirrors `ExplainLayer` in
 *  `engine/domain/access.ts`, plus the human `label` computed server-side.
 *  `roleIds` usually has one entry, but can have more than one — per-person role
 *  ORDER isn't wired yet, so two roles can share a precedence and therefore a
 *  tier; `label` already folds them together ("Admin + Member"). */
export const AccessExplainLayer = Schema.Struct({
  precedence: Schema.Number,
  roleIds: Schema.Array(Schema.NullOr(Schema.String)),
  label: Schema.String,
  ruleIds: Schema.Array(Schema.String),
  verdict: Schema.Literals(["allow", "deny", "silent"]),
  decided: Schema.Boolean,
})
export type AccessExplainLayer = Schema.Schema.Type<typeof AccessExplainLayer>

/** "Why can/can't this member do X on Y?" — the ordered layer trace behind one
 *  specific decision. `effectiveAccess` lists every rule that applies; this
 *  answers one targeted question and shows what each layer said, in order,
 *  including the ones that stayed silent. */
export const ExplainAccess = Schema.Struct({
  userId: Schema.String,
  action: AccessActionName,
  resourceType: AccessResourceTypeOut,
  resourceId: Schema.NullOr(Schema.String),
  outcome: Schema.Boolean,
  unrestricted: Schema.Boolean,
  decidedByFallback: Schema.Boolean,
  fallback: Schema.Boolean,
  layers: Schema.Array(AccessExplainLayer),
})
export type ExplainAccess = Schema.Schema.Type<typeof ExplainAccess>

// ── protocol generation ───────────────────────────────────────────────────────

/**
 * The RPC wire generation, bumped whenever the wire changes in a way an existing
 * client cannot read.
 *
 * - 1 — Effect 3 (`@effect/rpc` 0.x). A failure's cause is a tree
 *   (`{ _tag: "Fail", error }`, `Sequential`, `Parallel` …). Sent no header.
 * - 2 — Effect 4 (`effect/rpc`). A failure's cause is a flat array of reasons.
 *   A v1 client cannot decode a v2 error, nor a v2 client a v1 one.
 *
 * Every client the repo owns sends it on every request (`layerRpcProtocolHttp`),
 * the server refuses anything else BEFORE decoding, and stamps it on every
 * response — so either side can tell which one is out of date.
 */
export const RPC_PROTOCOL_VERSION = 2

/** The request AND response header carrying `RPC_PROTOCOL_VERSION`. */
export const RPC_PROTOCOL_HEADER = "x-kahuna-rpc-protocol"

/**
 * `RpcClient.layerProtocolHttp` with the protocol header on every request — the
 * only way a client in this repo should reach `/api/rpc`, so none can forget it.
 *
 * The URL is SET, not handed to `layerProtocolHttp`: Effect 4 joins that `url`
 * with the request's empty path as `<url>/`, so `/api/rpc` would be posted to
 * `/api/rpc/` — a route the server (and every older server) does not have.
 */
export const layerRpcProtocolHttp = (options: {
  readonly url: string
  readonly transformClient?: <E, R>(
    client: HttpClient.HttpClient.With<E, R>,
  ) => HttpClient.HttpClient.With<E, R>
}) =>
  RpcClient.layerProtocolHttp({
    url: "",
    transformClient: (client) =>
      HttpClient.mapRequest(
        options.transformClient ? options.transformClient(client) : client,
        (request) =>
          request.pipe(
            HttpClientRequest.setUrl(options.url),
            HttpClientRequest.setHeader(RPC_PROTOCOL_HEADER, String(RPC_PROTOCOL_VERSION)),
          ),
      ),
  })

export class KahunaRpcs extends RpcGroup.make(
  Rpc.make("listConcepts", {
    payload: {
      includeArchived: Schema.optional(Schema.Boolean),
      withCounts: Schema.optional(Schema.Boolean),
    },
    success: Schema.Array(Concept),
    error: RpcError,
  }),
  Rpc.make("createConcept", {
    // The client picks the default color (a free pill-palette hex, unique among
    // the org's concepts) — the server stores it verbatim like an explicit pick.
    payload: {
      name: Schema.String,
      color: Schema.optional(Schema.NullOr(Schema.String)),
      /** Who can see it, per role, chosen while naming it. Absent = the creation
       *  template decides. Only `view`: everything else comes from the template. */
      access: Schema.optional(
        Schema.Array(Schema.Struct({ roleId: Schema.String, view: Schema.Boolean })),
      ),
    },
    success: Concept,
    error: RpcError,
  }),
  Rpc.make("updateConcept", {
    payload: {
      id: Schema.String,
      description: Schema.NullOr(Schema.String),
      name: Schema.optional(Schema.String),
      // Omitted → unchanged; null / blank → cleared back to the singular fallback.
      pluralName: Schema.optional(Schema.NullOr(Schema.String)),
      // Omitted → left unchanged (so the name/description save never wipes them).
      icon: Schema.optional(Schema.NullOr(Schema.String)),
      color: Schema.optional(Schema.NullOr(Schema.String)),
      // Toggle per-concept versioning (admin). Disabling is rejected if any record
      // already has multiple versions or an open draft (VERSIONING_IN_USE).
      versioningEnabled: Schema.optional(Schema.Boolean),
      // Allow amending published versions (admin). Needs no guard either way:
      // tightening back to 'draft' just re-freezes them.
      editReach: Schema.optional(EditReach),
      // 'all' = every publish becomes a request a named approver signs off.
      approvalPolicy: Schema.optional(ApprovalPolicy),
      staticLabelIds: Schema.optional(Schema.Array(Schema.String)),
      defaultLabelIds: Schema.optional(Schema.Array(Schema.String)),
    },
    success: Concept,
    error: RpcError,
  }),
  // Set (or clear with null) a concept's org-wide default record version-detail layout.
  // NOT admin-gated — any member may shape the layout (unlike the identity/
  // versioning edits in updateConcept).
  Rpc.make("setConceptRecordView", {
    payload: { id: Schema.String, recordView: Schema.NullOr(RecordViewLayout) },
    success: Concept,
    error: RpcError,
  }),
  // Set (or clear with null) whether a concept's records show in the task list.
  // Admin-gated; allowed on managed (integration) concepts — it shapes the task
  // list, not the concept's schema or data.
  Rpc.make("setConceptTaskSource", {
    payload: { id: Schema.String, taskSource: Schema.NullOr(TaskSource) },
    success: Concept,
    error: RpcError,
  }),
  // Set (or clear with null) the field used as a concept's record version display label
  // ("title"). Admin-gated (a schema-shaping choice). Rejected for managed concepts
  // (the integration owns it).
  Rpc.make("setConceptTitleField", {
    payload: { id: Schema.String, titleFieldId: Schema.NullOr(Schema.String) },
    success: Concept,
    error: RpcError,
  }),
  // Turn "single record" mode on or off. Admin-gated, and applied IMMEDIATELY —
  // NOT part of `updateConcept`'s batched patch, because switching on also creates
  // the concept's one record in the same transaction. `fields` seeds that record;
  // it is required in practice whenever the concept has required fields (the
  // engine runs the ordinary `checkRequired`, so a short payload rolls the whole
  // toggle back). Rejected for managed concepts.
  Rpc.make("setConceptSingleRecord", {
    payload: {
      conceptId: Schema.String,
      singleRecord: Schema.Boolean,
      fields: Schema.optional(Fields),
      /** Staged file-property values for the seeded record (see createRecord). */
      files: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    },
    success: Concept,
    error: RpcError,
  }),
  Rpc.make("archiveConcept", {
    payload: { id: Schema.String },
    success: Concept,
    error: RpcError,
  }),
  Rpc.make("restoreConcept", {
    payload: { id: Schema.String },
    success: Concept,
    error: RpcError,
  }),
  // Hard delete — permanently removes the concept and its field defs.
  Rpc.make("deleteConcept", {
    payload: { id: Schema.String },
    success: Concept,
    error: RpcError,
  }),
  Rpc.make("listLabels", {
    payload: { includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(Label),
    error: RpcError,
  }),
  Rpc.make("createLabel", {
    payload: {
      name: Schema.String,
      color: Schema.optional(Schema.NullOr(Schema.String)),
      primary: Schema.optional(Schema.Boolean),
    },
    success: Label,
    error: RpcError,
  }),
  Rpc.make("renameLabel", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      color: Schema.optional(Schema.NullOr(Schema.String)),
      primary: Schema.optional(Schema.Boolean),
    },
    success: Label,
    error: RpcError,
  }),
  Rpc.make("archiveLabel", {
    payload: { id: Schema.String },
    success: Label,
    error: RpcError,
  }),
  Rpc.make("restoreLabel", {
    payload: { id: Schema.String },
    success: Label,
    error: RpcError,
  }),
  // Hard delete — permanently removes the label from the vocabulary.
  Rpc.make("deleteLabel", {
    payload: { id: Schema.String },
    success: Label,
    error: RpcError,
  }),
  Rpc.make("listFields", {
    payload: { conceptId: Schema.String, includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(Field),
    error: RpcError,
  }),
  Rpc.make("getConceptGraph", { success: ConceptGraph, error: RpcError }),
  Rpc.make("getGraphLayout", { success: GraphLayout, error: RpcError }),
  // Org-wide concept graph look settings (gear next to Layout). Replace, not merge.
  Rpc.make("getGraphStyle", { success: GraphStyle, error: RpcError }),
  Rpc.make("saveGraphStyle", {
    payload: { style: GraphStyle },
    success: GraphStyle,
    error: RpcError,
  }),
  Rpc.make("saveGraphLayout", {
    payload: { positions: GraphLayout },
    success: GraphLayout,
    error: RpcError,
  }),
  // Saved positions for one record's relationship graph (record version-page tile),
  // keyed by the root record; same merge-patch contract as the concept canvas.
  Rpc.make("getRecordGraphLayout", {
    payload: { recordId: Schema.String },
    success: GraphLayout,
    error: RpcError,
  }),
  Rpc.make("saveRecordGraphLayout", {
    payload: { recordId: Schema.String, positions: GraphLayout },
    success: GraphLayout,
    error: RpcError,
  }),
  Rpc.make("addField", {
    payload: {
      conceptId: Schema.String,
      name: Schema.String,
      kind: FieldKind,
      config: Schema.optional(FieldConfig),
      formula: Schema.optional(Schema.String),
      icon: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: Field,
    error: RpcError,
  }),
  Rpc.make("updateField", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      config: Schema.optional(FieldConfig),
      formula: Schema.optional(Schema.NullOr(Schema.String)),
      icon: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: Field,
    error: RpcError,
  }),
  Rpc.make("archiveField", {
    payload: { id: Schema.String },
    success: Field,
    error: RpcError,
  }),
  Rpc.make("restoreField", {
    payload: { id: Schema.String },
    success: Field,
    error: RpcError,
  }),
  // Hard delete — permanently removes the field def.
  Rpc.make("deleteField", {
    payload: { id: Schema.String },
    success: Field,
    error: RpcError,
  }),
  // Batch-set field display positions for a concept (drag reorder).
  Rpc.make("reorderFields", {
    payload: {
      conceptId: Schema.String,
      orders: Schema.Array(Schema.Struct({ id: Schema.String, position: Schema.Number })),
    },
    success: Schema.Array(Field),
    error: RpcError,
  }),
  Rpc.make("listRecords", {
    payload: { conceptId: Schema.String, includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(RecordVersion),
    error: RpcError,
  }),
  Rpc.make("getRecord", {
    payload: { id: Schema.String },
    success: RecordDetail,
    error: RpcError,
  }),
  // The sole record of a single-record concept, in the SAME shape as `getRecord`
  // so `/c/<slug>` renders through the ordinary record view. Null means the concept
  // has no record — impossible while the flag is on, so the client treats it as a
  // recoverable fault rather than an empty state.
  Rpc.make("getSingleRecord", {
    payload: { conceptId: Schema.String },
    success: Schema.NullOr(RecordDetail),
    error: RpcError,
  }),
  Rpc.make("getChanged", { success: Schema.Array(FeedItem), error: RpcError }),
  // A larger/filterable recent-events window for the dashboard Trend + Activity
  // widgets. `since` = epoch ms lower bound; `conceptId` restricts to that
  // concept's record version events.
  Rpc.make("listEvents", {
    payload: {
      conceptId: Schema.optional(Schema.NullOr(Schema.String)),
      since: Schema.optional(Schema.Number),
      limit: Schema.optional(Schema.Number),
    },
    success: Schema.Array(FeedItem),
    error: RpcError,
  }),
  // `files`: file-property values for the new record — `fieldId → STAGED
  // upload ids` (POST /api/attachments/staged), in display order. Claimed in the
  // create transaction, so a `required` file property can be met at creation.
  Rpc.make("createRecord", {
    payload: {
      conceptId: Schema.String,
      fields: Fields,
      files: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    },
    success: RecordVersion,
    error: RpcError,
  }),
  Rpc.make("updateRecord", {
    payload: { id: Schema.String, expectedVersion: Schema.Number, patch: Fields },
    success: RecordVersion,
    error: RpcError,
  }),
  Rpc.make("transitionRecord", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      field: Schema.String,
      to: Schema.String,
    },
    success: RecordVersion,
    error: RpcError,
  }),
  Rpc.make("archiveRecordVersion", {
    payload: { id: Schema.String, expectedVersion: Schema.Number },
    success: RecordVersion,
    error: RpcError,
  }),
  Rpc.make("restoreRecordVersion", {
    payload: { id: Schema.String, expectedVersion: Schema.Number },
    success: RecordVersion,
    error: RpcError,
  }),
  // Hard delete — permanently removes the record version and its event stream.
  Rpc.make("deleteRecordVersion", {
    payload: { id: Schema.String },
    success: RecordVersion,
    error: RpcError,
  }),
  // ── versioning ──────────────────────────────────────────────────────────────
  // All versions of a record (draft + published), oldest first — the detail panel.
  Rpc.make("listVersions", {
    payload: { recordId: Schema.String },
    success: Schema.Array(RecordVersion),
    error: RpcError,
  }),
  // Open a new editable draft cloned from the record's latest published version.
  Rpc.make("newVersion", {
    payload: { recordId: Schema.String },
    success: RecordVersion,
    error: RpcError,
  }),
  // Freeze a draft: draft → published (permanent). Bumps the event counter.
  // With an approver (required under approvalPolicy 'all')
  // it instead opens an approval request and locks the draft; the result is the
  // still-draft version with `release.pending` set.
  Rpc.make("publishVersion", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      ...ReleaseInfoFields,
      approverId: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: RecordVersion,
    error: RpcError,
  }),
  // The named approver signs off → the draft publishes with the request's text.
  // Needs READ access to the record, not write.
  Rpc.make("approveVersion", {
    payload: { id: Schema.String },
    success: RecordVersion,
    error: RpcError,
  }),
  // The named approver refuses; the draft unlocks.
  Rpc.make("rejectVersion", {
    payload: { id: Schema.String, reason: Schema.optional(Schema.NullOr(Schema.String)) },
    success: RecordVersion,
    error: RpcError,
  }),
  // A record writer pulls an open request back; the draft unlocks.
  Rpc.make("withdrawApproval", {
    payload: { id: Schema.String },
    success: RecordVersion,
    error: RpcError,
  }),
  // Backfill release info on a PUBLISHED version (only keys present change; null
  // clears). Refused on a version approved inside Kahuna.
  Rpc.make("setVersionInfo", {
    payload: {
      id: Schema.String,
      ...ReleaseInfoFields,
      attributedAuthor: Schema.optional(Schema.NullOr(Schema.String)),
      attributedApprover: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: RecordVersion,
    error: RpcError,
  }),
  // Import one pre-Kahuna Document History row as a published history version
  // placed BEFORE every existing version (so import newest first).
  Rpc.make("importHistoricalVersion", {
    payload: {
      recordId: Schema.String,
      name: Schema.String,
      note: Schema.optional(Schema.NullOr(Schema.String)),
      effectiveDate: Schema.String,
      attributedAuthor: Schema.optional(Schema.NullOr(Schema.String)),
      attributedApprover: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: RecordVersion,
    error: RpcError,
  }),
  // Discard an open draft (hard delete of the draft row + its cloned edges).
  Rpc.make("discardDraft", {
    payload: { id: Schema.String },
    success: RecordVersion,
    error: RpcError,
  }),
  // Whole-record (lineage) archive / restore — hides or restores every version.
  Rpc.make("archiveRecord", {
    payload: { recordId: Schema.String },
    success: KmRecord,
    error: RpcError,
  }),
  Rpc.make("restoreRecord", {
    payload: { recordId: Schema.String },
    success: KmRecord,
    error: RpcError,
  }),
  // Search target record versions of a concept (head/latest per record) for the relation
  // picker. Returns one candidate per record.
  Rpc.make("searchRecords", {
    payload: {
      conceptId: Schema.String,
      query: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Number),
    },
    success: Schema.Array(RecordPick),
    error: RpcError,
  }),
  // Create a relation edge. Target is `toVersionId` (pinned) or `toRecordId`
  // (general / "Latest"); `toId` legacy record version id also accepted.
  Rpc.make("createRelation", {
    payload: {
      fieldId: Schema.String,
      fromId: Schema.String,
      toRecordId: Schema.optional(Schema.String),
      toVersionId: Schema.optional(Schema.String),
      toId: Schema.optional(Schema.String),
      properties: Schema.optional(Fields),
    },
    success: Relation,
    error: RpcError,
  }),
  Rpc.make("removeRelation", {
    payload: { relationId: Schema.String },
    success: Relation,
    error: RpcError,
  }),
  Rpc.make("listViews", { success: Schema.Array(SidebarView), error: RpcError }),
  Rpc.make("createView", {
    payload: {
      name: Schema.String,
      icon: Schema.optional(Schema.NullOr(Schema.String)),
      scope: Schema.Literals(["personal", "org"]),
      body: SidebarViewBody,
    },
    success: SidebarView,
    error: RpcError,
  }),
  Rpc.make("updateView", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      icon: Schema.optional(Schema.NullOr(Schema.String)),
      hidden: Schema.optional(Schema.Boolean),
      scope: Schema.optional(Schema.Literals(["personal", "org"])),
      body: Schema.optional(SidebarViewBody),
    },
    success: SidebarView,
    error: RpcError,
  }),
  Rpc.make("deleteView", {
    payload: { id: Schema.String },
    success: SidebarView,
    error: RpcError,
  }),
  Rpc.make("reorderViews", {
    payload: {
      orders: Schema.Array(Schema.Struct({ id: Schema.String, position: Schema.Number })),
    },
    success: Schema.Array(SidebarView),
    error: RpcError,
  }),
  /** Page dashboards only (the switcher). Record dashboards: `listRecordDashboards`. */
  Rpc.make("listDashboards", { success: Schema.Array(Dashboard), error: RpcError }),
  /** Every dashboard (page + record) — the settings management list groups both. */
  Rpc.make("listAllDashboards", { success: Schema.Array(Dashboard), error: RpcError }),
  /** A concept's record dashboards (org-shared templates), default first. */
  Rpc.make("listRecordDashboards", {
    payload: { conceptId: Schema.String },
    success: Schema.Array(Dashboard),
    error: RpcError,
  }),
  Rpc.make("createDashboard", {
    payload: {
      name: Schema.String,
      icon: Schema.optional(Schema.NullOr(Schema.String)),
      scope: Schema.Literals(["personal", "org"]),
      body: DashboardBody,
      /** "record" creates a per-concept template (forced org-shared, appended last);
       *  "conceptId" is then required. Absent/"page" = a free-standing dashboard. */
      kind: Schema.optional(Schema.Literals(["page", "record"])),
      conceptId: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: Dashboard,
    error: RpcError,
  }),
  Rpc.make("updateDashboard", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      icon: Schema.optional(Schema.NullOr(Schema.String)),
      hidden: Schema.optional(Schema.Boolean),
      scope: Schema.optional(Schema.Literals(["personal", "org"])),
      body: Schema.optional(DashboardBody),
      /** Repoint a RECORD dashboard at a different concept. Its widgets reference
       *  the old concept's fields, so the caller resets `body` alongside this.
       *  The row is appended last in the new concept's view order. */
      conceptId: Schema.optional(Schema.NullOr(Schema.String)),
      /** Optimistic-concurrency guard: if set and it no longer matches the row's
       *  current `updatedAt`, the update is rejected (someone else edited it). */
      expectedUpdatedAt: Schema.optional(Schema.DateFromString),
    },
    success: Dashboard,
    error: RpcError,
  }),
  Rpc.make("deleteDashboard", {
    payload: { id: Schema.String },
    success: Dashboard,
    error: RpcError,
  }),
  Rpc.make("reorderDashboards", {
    payload: {
      orders: Schema.Array(Schema.Struct({ id: Schema.String, position: Schema.Number })),
    },
    success: Schema.Array(Dashboard),
    error: RpcError,
  }),
  // ── annotation layer: notes ───────────────────────────────────────────────────
  Rpc.make("listNotes", {
    payload: { subjectId: Schema.String, includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(Note),
    error: RpcError,
  }),
  Rpc.make("createNote", {
    payload: {
      subjectId: Schema.NullOr(Schema.String),
      body: Schema.String,
      customFields: Schema.optional(Fields),
    },
    success: Note,
    error: RpcError,
  }),
  Rpc.make("updateNote", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      body: Schema.optional(Schema.String),
      customFields: Schema.optional(Fields),
    },
    success: Note,
    error: RpcError,
  }),
  Rpc.make("archiveNote", {
    payload: { id: Schema.String, expectedVersion: Schema.Number },
    success: Note,
    error: RpcError,
  }),
  Rpc.make("restoreNote", {
    payload: { id: Schema.String, expectedVersion: Schema.Number },
    success: Note,
    error: RpcError,
  }),
  // Hard delete (purge) — author/assignee/admin gated at the boundary.
  Rpc.make("deleteNote", {
    payload: { id: Schema.String },
    success: Note,
    error: RpcError,
  }),
  // ── annotation layer: tasks ───────────────────────────────────────────────────
  // Filter superset: per-record panel passes `subjectId`; global "My Tasks" passes
  // assignee/status/due. Omit `subjectId` for every task, attached or not;
  // `null` = only tasks on NO record. `conceptId` = only tasks on that concept's records.
  Rpc.make("listTasks", {
    payload: {
      subjectId: Schema.optional(Schema.NullOr(Schema.String)),
      conceptId: Schema.optional(Schema.String),
      assignee: Schema.optional(Schema.String),
      statusId: Schema.optional(Schema.String),
      dueBefore: Schema.optional(Schema.String),
      dueAfter: Schema.optional(Schema.String),
      includeArchived: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Number),
    },
    success: Schema.Array(Task),
    error: RpcError,
  }),
  // Records of concepts shown in the task list (`Concept.taskSource`) that are
  // open and assigned to the caller, across every such concept the caller can read.
  Rpc.make("listTaskRecords", {
    payload: {},
    success: Schema.Array(TaskRecord),
    error: RpcError,
  }),
  // Batch-resolve task subjects (record ids) to routable record versions +
  // display labels — the global Tasks page's record chips.
  Rpc.make("resolveTaskSubjects", {
    payload: { subjectIds: Schema.Array(Schema.String) },
    success: Schema.Array(TaskSubjectRef),
    error: RpcError,
  }),
  // Batch-resolve the `@` mentions in one document to live labels + routes.
  // Never fails on an individual target: an unresolvable one degrades to a null
  // href, which is how mention permissions are enforced. See `MentionRef`.
  Rpc.make("resolveMentions", {
    payload: { refs: Schema.Array(MentionTarget) },
    success: Schema.Array(MentionRef),
    error: RpcError,
  }),
  // Everything that mentions this record (a record id). Sources the caller
  // may not read are dropped — see `BacklinkRef`.
  Rpc.make("listBacklinks", {
    payload: { recordId: Schema.String },
    success: Schema.Array(BacklinkRef),
    error: RpcError,
  }),
  // Records-only typeahead for the `@` menu, ACROSS every concept the caller may
  // read (`searchRecords` is per-concept, which an `@` menu can't fan out over).
  // Deliberately narrow so it doesn't become a dumping ground: people, concepts,
  // dashboards and pages are all already client-cached and composed there.
  Rpc.make("searchMentionableRecords", {
    payload: { query: Schema.String, limit: Schema.optional(Schema.Number) },
    success: Schema.Array(MentionRef),
    error: RpcError,
  }),
  Rpc.make("createTask", {
    payload: {
      subjectId: Schema.NullOr(Schema.String),
      title: Schema.String,
      description: Schema.optional(Schema.NullOr(RichTextEnvelope)),
      statusId: Schema.optional(Schema.NullOr(Schema.String)),
      priorityId: Schema.optional(Schema.NullOr(Schema.String)),
      labelIds: Schema.optional(Schema.Array(Schema.String)),
      assignee: Schema.optional(Schema.NullOr(Schema.String)),
      dueAt: Schema.optional(Schema.NullOr(Schema.String)),
      customFields: Schema.optional(Fields),
    },
    success: Task,
    error: RpcError,
  }),
  Rpc.make("updateTask", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      title: Schema.optional(Schema.String),
      description: Schema.optional(Schema.NullOr(RichTextEnvelope)),
      priorityId: Schema.optional(Schema.NullOr(Schema.String)),
      labelIds: Schema.optional(Schema.Array(Schema.String)),
      dueAt: Schema.optional(Schema.NullOr(Schema.String)),
      customFields: Schema.optional(Fields),
    },
    success: Task,
    error: RpcError,
  }),
  Rpc.make("setTaskStatus", {
    payload: { id: Schema.String, expectedVersion: Schema.Number, statusId: Schema.String },
    success: Task,
    error: RpcError,
  }),
  Rpc.make("assignTask", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      assignee: Schema.NullOr(Schema.String),
    },
    success: Task,
    error: RpcError,
  }),
  // Snooze (hide from "open" lists until `until` passes) / unsnooze (null).
  Rpc.make("snoozeTask", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      until: Schema.NullOr(Schema.String),
    },
    success: Task,
    error: RpcError,
  }),
  // Block (optional reason + optional blocking-task pointer) / unblock (null).
  Rpc.make("setTaskBlocked", {
    payload: {
      id: Schema.String,
      expectedVersion: Schema.Number,
      blocked: Schema.NullOr(
        Schema.Struct({
          reason: Schema.optional(Schema.NullOr(Schema.String)),
          taskId: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    },
    success: Task,
    error: RpcError,
  }),
  Rpc.make("archiveTask", {
    payload: { id: Schema.String, expectedVersion: Schema.Number },
    success: Task,
    error: RpcError,
  }),
  Rpc.make("restoreTask", {
    payload: { id: Schema.String, expectedVersion: Schema.Number },
    success: Task,
    error: RpcError,
  }),
  Rpc.make("deleteTask", {
    payload: { id: Schema.String },
    success: Task,
    error: RpcError,
  }),
  // Per-record activity: union of the lineage's record version/record events + its
  // annotations' note/task/attachment events. `subjectId` = the record id.
  Rpc.make("getActivity", {
    payload: { subjectId: Schema.String, limit: Schema.optional(Schema.Number) },
    success: Schema.Array(FeedItem),
    error: RpcError,
  }),
  // ── annotation layer: files ───────────────────────────────────────────────────
  // Metadata only — the bytes ride plain HTTP (raw-body POST /api/records/:id/
  // attachments or /api/buckets/:id/attachments, binary GET /api/attachments/:id/
  // download). Exactly one scope: recordId (or recordVersionId, resolved to its lineage
  // server-side — the Files widget stores a record version ref) = one record;
  // bucketId = one widget's own files; conceptId = recent across its records;
  // none = org-wide recent, which omits files in a non-shared bucket.
  Rpc.make("listFiles", {
    payload: {
      recordId: Schema.optional(Schema.String),
      recordVersionId: Schema.optional(Schema.String),
      bucketId: Schema.optional(Schema.String),
      conceptId: Schema.optional(Schema.String),
      includeArchived: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Number),
    },
    success: Schema.Array(Attachment),
    error: RpcError,
  }),
  // File properties. Upload straight into one with `?field=<fieldId>` on the
  // record upload route. `moveFile` puts an existing record file into a property
  // of the same record, out of one (`fieldId: null` → a loose Files-panel file),
  // or between two; into a single-file property it REPLACES (the old value is
  // archived). Anyone who may write the record.
  Rpc.make("moveFile", {
    payload: { id: Schema.String, fieldId: Schema.NullOr(Schema.String) },
    success: Attachment,
    error: RpcError,
  }),
  // Display order of one property's files on one record: `ids` first, in order;
  // any live file not listed keeps its place after them. Returns the property's
  // files (archived included), ordered. Any member who may write the record.
  Rpc.make("reorderFieldFiles", {
    payload: {
      recordId: Schema.String,
      fieldId: Schema.String,
      ids: Schema.Array(Schema.String),
    },
    success: Schema.Array(Attachment),
    error: RpcError,
  }),
  Rpc.make("archiveFile", {
    payload: { id: Schema.String },
    success: Attachment,
    error: RpcError,
  }),
  Rpc.make("restoreFile", {
    payload: { id: Schema.String },
    success: Attachment,
    error: RpcError,
  }),
  // Hard delete (purge): row + every version's bytes gone, the event tombstone
  // stays. Record files: anyone who may write the record; widget files: the
  // uploader or an admin (same for archive/restore).
  Rpc.make("deleteFile", {
    payload: { id: Schema.String },
    success: Attachment,
    error: RpcError,
  }),
  // ── file versions (record files only; anyone who may write the record) ─────
  // Upload a new version: raw-body POST /api/attachments/:id/versions (headers as
  // an upload, plus UPLOAD_NOTE_HEADER). Reading needs read access to the record.
  Rpc.make("listFileVersions", {
    payload: { id: Schema.String },
    success: Schema.Array(AttachmentVersion),
    error: RpcError,
  }),
  // A NEW latest version with version `n`'s bytes (copied). History is kept.
  Rpc.make("restoreFileVersionAsLatest", {
    payload: { id: Schema.String, n: Schema.Number },
    success: AttachmentVersionChange,
    error: RpcError,
  }),
  // Archive / un-archive one version (not the latest).
  Rpc.make("archiveFileVersion", {
    payload: { id: Schema.String, n: Schema.Number },
    success: AttachmentVersionChange,
    error: RpcError,
  }),
  Rpc.make("restoreFileVersion", {
    payload: { id: Schema.String, n: Schema.Number },
    success: AttachmentVersionChange,
    error: RpcError,
  }),
  // Delete an ARCHIVED version's bytes for good; the row stays as a tombstone.
  Rpc.make("deleteFileVersion", {
    payload: { id: Schema.String, n: Schema.Number },
    success: AttachmentVersionChange,
    error: RpcError,
  }),
  // Purge a whole widget bucket — used when a Files widget or its dashboard is
  // deleted and the user chooses to discard the files. An empty/unknown bucket
  // returns []; a bucket holding another member's upload needs admin.
  Rpc.make("purgeBucket", {
    payload: { bucketId: Schema.String },
    success: Schema.Array(Attachment),
    error: RpcError,
  }),
  // Apply the widget's "Also list elsewhere" toggle to the files already in the
  // bucket — the flag is stamped per row at upload, so without this a bucket the
  // user just made private would keep listing its existing files org-wide.
  // Returns only the rows that changed ([] when already in that state).
  Rpc.make("setBucketShared", {
    payload: { bucketId: Schema.String, shared: Schema.Boolean },
    success: Schema.Array(Attachment),
    error: RpcError,
  }),
  // ── annotation layer: task statuses (admin) ───────────────────────────────────
  Rpc.make("listTaskStatuses", {
    payload: { includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(TaskStatus),
    error: RpcError,
  }),
  Rpc.make("createTaskStatus", {
    payload: {
      name: Schema.String,
      category: TaskStatusCategory,
      color: Schema.optional(Schema.NullOr(Schema.String)),
      isDefault: Schema.optional(Schema.Boolean),
    },
    success: TaskStatus,
    error: RpcError,
  }),
  Rpc.make("updateTaskStatus", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      color: Schema.optional(Schema.NullOr(Schema.String)),
      category: Schema.optional(TaskStatusCategory),
      isDefault: Schema.optional(Schema.Boolean),
    },
    success: TaskStatus,
    error: RpcError,
  }),
  Rpc.make("archiveTaskStatus", {
    payload: { id: Schema.String },
    success: TaskStatus,
    error: RpcError,
  }),
  Rpc.make("restoreTaskStatus", {
    payload: { id: Schema.String },
    success: TaskStatus,
    error: RpcError,
  }),
  Rpc.make("reorderTaskStatuses", {
    payload: {
      orders: Schema.Array(Schema.Struct({ id: Schema.String, position: Schema.Number })),
    },
    success: Schema.Array(TaskStatus),
    error: RpcError,
  }),
  // ── annotation layer: task priorities (admin) ─────────────────────────────────
  Rpc.make("listTaskPriorities", {
    payload: { includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(TaskPriority),
    error: RpcError,
  }),
  Rpc.make("createTaskPriority", {
    payload: {
      name: Schema.String,
      color: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: TaskPriority,
    error: RpcError,
  }),
  Rpc.make("updateTaskPriority", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      color: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: TaskPriority,
    error: RpcError,
  }),
  Rpc.make("archiveTaskPriority", {
    payload: { id: Schema.String },
    success: TaskPriority,
    error: RpcError,
  }),
  Rpc.make("restoreTaskPriority", {
    payload: { id: Schema.String },
    success: TaskPriority,
    error: RpcError,
  }),
  Rpc.make("reorderTaskPriorities", {
    payload: {
      orders: Schema.Array(Schema.Struct({ id: Schema.String, position: Schema.Number })),
    },
    success: Schema.Array(TaskPriority),
    error: RpcError,
  }),
  // ── annotation layer: custom-field definitions (admin) ─────────────────────────
  Rpc.make("listAnnotationFields", {
    payload: { annotationType: AnnotationType, includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(AnnotationField),
    error: RpcError,
  }),
  Rpc.make("addAnnotationField", {
    payload: {
      annotationType: AnnotationType,
      name: Schema.String,
      kind: FieldKind,
      config: Schema.optional(FieldConfig),
      icon: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: AnnotationField,
    error: RpcError,
  }),
  Rpc.make("updateAnnotationField", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      config: Schema.optional(FieldConfig),
      icon: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: AnnotationField,
    error: RpcError,
  }),
  Rpc.make("archiveAnnotationField", {
    payload: { id: Schema.String },
    success: AnnotationField,
    error: RpcError,
  }),
  Rpc.make("restoreAnnotationField", {
    payload: { id: Schema.String },
    success: AnnotationField,
    error: RpcError,
  }),
  Rpc.make("reorderAnnotationFields", {
    payload: {
      annotationType: AnnotationType,
      orders: Schema.Array(Schema.Struct({ id: Schema.String, position: Schema.Number })),
    },
    success: Schema.Array(AnnotationField),
    error: RpcError,
  }),
  // Record version-view layout prefs: both calls target the CALLER's own row
  // (owner-only by construction — no userId in the payload).
  Rpc.make("getRecordViewPrefs", {
    success: RecordViewPrefs,
    error: RpcError,
  }),
  Rpc.make("updateRecordViewPrefs", {
    payload: { body: RecordViewPrefsBody },
    success: RecordViewPrefs,
    error: RpcError,
  }),
  // Org data defaults: readable by any member (writing a money value needs the
  // default currency); the write is admin-gated (`configure` on the org).
  Rpc.make("getOrgSettings", { success: OrgSettings, error: RpcError }),
  Rpc.make("updateOrgSettings", {
    payload: { defaultCurrency: Schema.optional(Schema.NullOr(CurrencyCode)) },
    success: OrgSettings,
    error: RpcError,
  }),
  // Deactivation markers (admin-gated writes; the list is readable by any
  // member — it drives picker filtering and the directory toggle). A member
  // purge is NOT an RPC: it is DELETE /api/org/members/:userId (it must remove
  // the BetterAuth membership, which needs the raw request headers).
  Rpc.make("listDeactivatedMembers", {
    success: Schema.Array(DeactivatedMember),
    error: RpcError,
  }),
  Rpc.make("deactivateMember", {
    payload: { userId: Schema.String },
    success: DeactivatedMember,
    error: RpcError,
  }),
  Rpc.make("reactivateMember", {
    payload: { userId: Schema.String },
    success: Schema.Struct({ userId: Schema.String }),
    error: RpcError,
  }),
  // ── automations ─────────────────────────────────────────────────────────────
  // Admin-gated writes (an automation writes to everyone's records, so it is a
  // settings-level power, not a per-member one); the list is readable by any
  // member so a record's activity trail can be explained.
  Rpc.make("listAutomations", {
    payload: { includeArchived: Schema.optional(Schema.Boolean) },
    success: Schema.Array(Automation),
    error: RpcError,
  }),
  Rpc.make("getAutomation", {
    payload: { id: Schema.String },
    success: Automation,
    error: RpcError,
  }),
  Rpc.make("createAutomation", {
    payload: {
      name: Schema.String,
      trigger: AutomationTrigger,
      conditions: Schema.optional(Schema.Array(SidebarCondition)),
      match: Schema.optional(Schema.Literals(["all", "any"])),
      actions: Schema.Array(AutomationAction),
      enabled: Schema.optional(Schema.Boolean),
    },
    success: Automation,
    error: RpcError,
  }),
  Rpc.make("updateAutomation", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      trigger: Schema.optional(AutomationTrigger),
      conditions: Schema.optional(Schema.Array(SidebarCondition)),
      match: Schema.optional(Schema.Literals(["all", "any"])),
      actions: Schema.optional(Schema.Array(AutomationAction)),
      enabled: Schema.optional(Schema.Boolean),
    },
    success: Automation,
    error: RpcError,
  }),
  Rpc.make("archiveAutomation", {
    payload: { id: Schema.String },
    success: Automation,
    error: RpcError,
  }),
  Rpc.make("restoreAutomation", {
    payload: { id: Schema.String },
    success: Automation,
    error: RpcError,
  }),
  Rpc.make("deleteAutomation", {
    payload: { id: Schema.String },
    success: Schema.Struct({ id: Schema.String }),
    error: RpcError,
  }),
  Rpc.make("listAutomationRuns", {
    payload: { automationId: Schema.String, limit: Schema.optional(Schema.Number) },
    success: Schema.Array(AutomationRun),
    error: RpcError,
  }),
  /** The Test button: evaluate against recent records, write nothing. */
  Rpc.make("testAutomation", {
    payload: { id: Schema.String, limit: Schema.optional(Schema.Number) },
    success: AutomationDryRun,
    error: RpcError,
  }),
  // ── roles ───────────────────────────────────────────────────────────────────
  /** Every role in the org. Readable by ANY member: role names are org vocabulary
   *  (they show as pills on /members). The RULES inside a role need `configure` —
   *  see `listRules`. */
  Rpc.make("listRoles", { success: Schema.Array(AccessRole), error: RpcError }),
  /** Which roles a member holds. Readable by any member (the pills). */
  Rpc.make("rolesOf", {
    payload: { userId: Schema.String },
    success: Schema.Array(AccessRole),
    error: RpcError,
  }),
  /**
   * What the CALLER may do at org level — the client's replacement for reading
   * membership roles and deciding for itself.
   *
   * It has to come from the server now: "is this person an admin?" is whether they
   * hold `configure` through some role, and the client cannot see rules (they are
   * `configure`-gated, which is the very thing being asked about).
   */
  Rpc.make("myAccess", {
    success: Schema.Struct({
      isOwner: Schema.Boolean,
      canConfigure: Schema.Boolean,
      /** `configure` on `role` specifically — narrower than `canConfigure` (which
       *  is `org`) since P1/P3. Gates the member access page: giving someone a
       *  role, ordering their roles, and editing their personal overrides are all
       *  "may manage permissions", not "may administer the org". */
      canConfigureRoles: Schema.Boolean,
      /** Roles come from the identity provider (operator config,
       *  `IDP_ROLES_ENABLED`): who holds which people role, and owner vs member,
       *  cannot be changed in the app. */
      rolesManagedByIdp: Schema.Boolean,
    }),
    error: RpcError,
  }),
  /** Who holds a role. Actor ids — user ids, or `system:automation:<id>` for a bot. */
  Rpc.make("roleHolders", {
    payload: { roleId: Schema.String },
    success: Schema.Struct({ actors: Schema.Array(Schema.String) }),
    error: RpcError,
  }),
  /** Move every holder of one role onto another — what the turn-off dialog offers so
   *  taking a role away is not silently taking access away. Same category only. */
  Rpc.make("reassignRoleHolders", {
    payload: { fromRoleId: Schema.String, toRoleId: Schema.String },
    success: Schema.Struct({ moved: Schema.Number }),
    error: RpcError,
  }),
  /** The rules a role carries. `configure` — this is the sensitive half. */
  Rpc.make("listRules", {
    payload: { roleId: Schema.String },
    success: Schema.Array(AccessRule),
    error: RpcError,
  }),
  Rpc.make("createRole", {
    payload: {
      name: Schema.String,
      description: Schema.optional(Schema.String),
      /** Which category. Fixed at creation — see `AccessRoleService.create`. */
      kind: Schema.optional(AccessRoleKind),
      /** Copy this role's rules and templates as a starting point. A SNAPSHOT — later
       *  changes to the source do not propagate. */
      startFrom: Schema.optional(Schema.String),
    },
    success: AccessRole,
    error: RpcError,
  }),
  /** Rename, re-describe, flip either switch, or change what this role is based
   *  on. `kind` is absent on purpose. */
  Rpc.make("updateRole", {
    payload: {
      id: Schema.String,
      name: Schema.optional(Schema.String),
      description: Schema.optional(Schema.NullOr(Schema.String)),
      /** New actors of this kind receive it. */
      autoAssign: Schema.optional(Schema.Boolean),
      /** False turns the role off entirely, reversibly — see `AccessRole.active`. */
      active: Schema.optional(Schema.Boolean),
      /** null clears it. Omit to leave unchanged. Refused (`FieldValidationError`,
       *  422) for a self-reference, a cycle, a kind mismatch, or a personal role
       *  as the target — see `AccessRoleService.update`'s doc. */
      basedOn: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: AccessRole,
    error: RpcError,
  }),
  /** Delete a custom role. A managed one is refused (the seed would re-create it);
   *  turn it off with `updateRole({active: false})` instead. */
  Rpc.make("deleteRole", {
    payload: { id: Schema.String },
    success: Schema.Struct({ id: Schema.String }),
    error: RpcError,
  }),
  Rpc.make("assignRole", {
    payload: { roleId: Schema.String, userId: Schema.String },
    success: Schema.Struct({ ok: Schema.Boolean }),
    error: RpcError,
  }),
  Rpc.make("unassignRole", {
    payload: { roleId: Schema.String, userId: Schema.String },
    success: Schema.Struct({ ok: Schema.Boolean }),
    error: RpcError,
  }),
  /** Set the ORDER one member's held roles resolve in — index 0 is the highest
   *  precedence. The member access page's drag-to-reorder writes this; it's the
   *  first thing in the app that ever sets `access_role_actors.position` away
   *  from its default. Silently skips any id the member doesn't hold. */
  Rpc.make("reorderMemberRoles", {
    payload: { userId: Schema.String, roleIds: Schema.Array(Schema.String) },
    success: Schema.Struct({ ok: Schema.Boolean }),
    error: RpcError,
  }),
  /** Get-or-create one member's personal role (Layer 1) — the row that carries
   *  their overrides, at a fixed precedence above every ordinary role. Safe to
   *  call just from opening the member access page's Personal Overrides
   *  section; see `AccessRoleService.ensurePersonalRole`'s doc for why viewing
   *  rather than editing is what creates it. */
  Rpc.make("ensurePersonalRole", {
    payload: { userId: Schema.String },
    success: AccessRole,
    error: RpcError,
  }),
  Rpc.make("addRule", {
    payload: {
      roleId: Schema.String,
      effect: Schema.Literals(["allow", "deny"]),
      actions: Schema.Array(AccessActionName),
      resourceType: AccessResourceType,
      resourceId: Schema.optional(Schema.NullOr(Schema.String)),
      conceptId: Schema.optional(Schema.NullOr(Schema.String)),
      condition: Schema.optional(Schema.NullOr(AccessCondition)),
    },
    success: Schema.Struct({ id: Schema.String }),
    error: RpcError,
  }),
  /** Replace a rule in place — it keeps its id, so the audit trail stays one subject. */
  Rpc.make("updateRule", {
    payload: {
      ruleId: Schema.String,
      effect: Schema.Literals(["allow", "deny"]),
      actions: Schema.Array(AccessActionName),
      resourceType: AccessResourceType,
      resourceId: Schema.optional(Schema.NullOr(Schema.String)),
      conceptId: Schema.optional(Schema.NullOr(Schema.String)),
      condition: Schema.optional(Schema.NullOr(AccessCondition)),
    },
    success: Schema.Struct({ id: Schema.String }),
    error: RpcError,
  }),
  /**
   * Replace a role's rules across one or more resource types, atomically — what a
   * permissions pane writes on Save.
   *
   * GROUPS, because a pane is no longer one resource type: "Concepts & records"
   * writes both from one table and its Save must be all-or-nothing.
   *
   * Each group is AUTHORITATIVE for its `(resourceType, scopeBy)` shape, blanket row
   * included — `resourceId: null` is the "All" row, meaning every resource of the
   * type including ones created later. Conditional rules are the one thing a group
   * never owns; the engine leaves them alone.
   */
  Rpc.make("setRoleRules", {
    payload: {
      roleId: Schema.String,
      groups: Schema.Array(
        Schema.Struct({
          resourceType: AccessResourceType,
          /** "concept" scopes by CONTAINER — the records half, whose rows are concepts. */
          scopeBy: Schema.optional(Schema.Literals(["resource", "concept"])),
          entries: Schema.Array(
            Schema.Struct({
              /** `null` = the blanket row. */
              resourceId: Schema.NullOr(Schema.String),
              allow: Schema.Array(AccessActionName),
              deny: Schema.Array(AccessActionName),
            }),
          ),
        }),
      ),
    },
    success: Schema.Struct({ ok: Schema.Boolean }),
    error: RpcError,
  }),
  Rpc.make("removeRule", {
    payload: { ruleId: Schema.String },
    success: Schema.Struct({ id: Schema.String }),
    error: RpcError,
  }),
  /** "What can this member see and do, and what grants it?" Anyone may ask about
   *  THEMSELVES (the self-serve answer to "why can't I see this?"); asking about
   *  someone else needs `configure`. */
  Rpc.make("effectiveAccess", {
    payload: { userId: Schema.optional(Schema.String) },
    success: EffectiveAccess,
    error: RpcError,
  }),
  /** "Why can/can't this member do THIS ONE THING?" — the targeted, traceable
   *  twin of `effectiveAccess`: pick a resource type + action (+ optionally one
   *  resource) and see every layer's verdict in order, not just the rules that
   *  happen to apply. Same self-vs-others gate as `effectiveAccess`. */
  Rpc.make("explainAccess", {
    payload: {
      userId: Schema.optional(Schema.String),
      resourceType: AccessResourceType,
      resourceId: Schema.optional(Schema.NullOr(Schema.String)),
      conceptId: Schema.optional(Schema.NullOr(Schema.String)),
      action: AccessActionName,
    },
    success: ExplainAccess,
    error: RpcError,
  }),
  // ── integrations: synced objects ───────────────────────────────────────────────
  // A binding's calls are open to an admin or the member whose connection it is
  // (each member's Google calendar is theirs); anyone else gets FORBIDDEN.
  // Setup refusals keep their codes: PENDING_CHANGES / SYNC_RUNNING / RESETTING
  // (409), NOT_FOUND (404), FORBIDDEN (403), the mapping codes (400).
  /** Synced objects: every one for an admin, else the caller's own connections'. */
  Rpc.make("listSyncBindings", {
    payload: {},
    success: Schema.Array(SyncBinding),
    error: RpcError,
  }),
  Rpc.make("setSyncEnabled", {
    payload: { bindingId: Schema.String, enabled: Schema.Boolean },
    success: Schema.Void,
    error: RpcError,
  }),
  Rpc.make("setSyncMode", {
    payload: { bindingId: Schema.String, mode: SyncMode },
    success: Schema.Void,
    error: RpcError,
  }),
  /** Pull now (queued). NOT_ENABLED while off. */
  Rpc.make("syncNow", {
    payload: { bindingId: Schema.String },
    success: Schema.Void,
    error: RpcError,
  }),
  /** What a reset would delete (`purge`) and leave in place, unlinked (`keep`). */
  Rpc.make("getSyncResetPreview", {
    payload: { bindingId: Schema.String },
    success: Schema.Struct({ purge: Schema.Number, keep: Schema.Number }),
    error: RpcError,
  }),
  /** Switch off and delete what it imported (runs as a job). */
  Rpc.make("resetSync", {
    payload: { bindingId: Schema.String },
    success: Schema.Void,
    error: RpcError,
  }),
  Rpc.make("getSyncMapping", {
    payload: { bindingId: Schema.String },
    success: SyncMapping,
    error: RpcError,
  }),
  /** Re-point the object. A member's concept (non-null `conceptId`) needs an admin. */
  Rpc.make("saveSyncMapping", {
    payload: { bindingId: Schema.String, ...SyncMappingInput },
    success: Schema.Void,
    error: RpcError,
  }),
  /** A few remote objects as a (possibly unsaved) mapping would land. Writes nothing. */
  Rpc.make("previewSyncMapping", {
    payload: { bindingId: Schema.String, ...SyncMappingInput },
    success: Schema.Array(SyncPreviewRow),
    error: RpcError,
  }),
  Rpc.make("getSyncScope", {
    payload: { bindingId: Schema.String },
    success: SyncScope,
    error: RpcError,
  }),
  Rpc.make("setSyncScopeMode", {
    payload: {
      bindingId: Schema.String,
      mode: SyncScopeMode,
      /** "newest" only: how many (1–1000). */
      limit: Schema.optional(Schema.NullOr(Schema.Number)),
    },
    success: Schema.Void,
    error: RpcError,
  }),
  /** Remote objects to pick from, newest first. BROWSE_UNSUPPORTED if it can't list. */
  Rpc.make("browseSyncRemote", {
    payload: {
      bindingId: Schema.String,
      search: Schema.optional(Schema.NullOr(Schema.String)),
      page: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: Schema.Struct({
      items: Schema.Array(SyncRemoteItem),
      nextPage: Schema.NullOr(Schema.String),
    }),
    error: RpcError,
  }),
  /** Include / exclude / clear remote objects; acted on right away. */
  Rpc.make("setSyncPicks", {
    payload: { bindingId: Schema.String, picks: Schema.Array(SyncPickChange) },
    success: Schema.Struct({ fetched: Schema.Number, released: Schema.Number }),
    error: RpcError,
  }),
  /** Pick the next `count` newest remote objects. */
  Rpc.make("includeNextSync", {
    payload: { bindingId: Schema.String, count: Schema.Number },
    success: Schema.Struct({ added: Schema.Number }),
    error: RpcError,
  }),
  /** Stop syncing one record (an admin, or the owner of every connection it comes from). */
  Rpc.make("stopSyncingRecord", {
    payload: { recordId: Schema.String },
    success: Schema.Struct({ bindings: Schema.Number }),
    error: RpcError,
  }),
  /** One record's pending pushes + conflicts (needs read access to the record). */
  Rpc.make("getRecordSyncState", {
    payload: { recordId: Schema.String },
    success: RecordSyncState,
    error: RpcError,
  }),
  /** Open conflicts, org-wide. Admin. */
  Rpc.make("listSyncConflicts", {
    payload: {},
    success: Schema.Array(SyncConflict),
    error: RpcError,
  }),
  /** "remote" settles; "local" re-applies through the ordinary write (and pushes). */
  Rpc.make("resolveSyncConflict", {
    payload: { id: Schema.String, keep: Schema.Literals(["local", "remote"]) },
    success: Schema.Void,
    error: RpcError,
  }),
  /** Dead sync jobs. Admin. */
  Rpc.make("listFailedSyncJobs", {
    payload: {},
    success: Schema.Array(FailedSyncJob),
    error: RpcError,
  }),
  Rpc.make("retrySyncJob", {
    payload: { id: Schema.Number },
    success: Schema.Void,
    error: RpcError,
  }),

  // ── integrations: Zero ─────────────────────────────────────────────────────────
  Rpc.make("getZeroStatus", { payload: {}, success: ZeroStatus, error: RpcError }),
  /** Admin. INVALID_API_KEY / NO_WORKSPACE (400), WORKSPACE_CHANGE_UNSUPPORTED (409). */
  Rpc.make("connectZero", {
    payload: { apiKey: Schema.String, workspaceId: Schema.optional(Schema.NullOr(Schema.String)) },
    success: ZeroConnectResult,
    error: RpcError,
  }),
  /** Admin. */
  Rpc.make("disconnectZero", { payload: {}, success: Schema.Void, error: RpcError }),

  // ── integrations: other providers ─────────────────────────────────────────────
  // Connect / disconnect of an org-wide provider is admin; Google and the Slack
  // user token are the caller's own. Connect refusals: API_KEY_REQUIRED,
  // INVALID_API_KEY (message = the provider's reason), NO_CAPABILITIES_ENABLED.
  Rpc.make("getLinearStatus", { payload: {}, success: LinearStatus, error: RpcError }),
  Rpc.make("connectLinear", {
    payload: { apiKey: Schema.String, webhookSecret: Schema.optional(NullStr) },
    success: LinearStatus,
    error: RpcError,
  }),
  Rpc.make("disconnectLinear", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("getPosthogStatus", { payload: {}, success: PosthogStatus, error: RpcError }),
  /** `host` is required for region "custom"; no `projectId` = the first project. */
  Rpc.make("connectPosthog", {
    payload: {
      apiKey: Schema.String,
      region: PosthogRegion,
      host: Schema.optional(NullStr),
      projectId: Schema.optional(NullStr),
    },
    success: PosthogStatus,
    error: RpcError,
  }),
  Rpc.make("disconnectPosthog", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("getApolloStatus", { payload: {}, success: ApolloStatus, error: RpcError }),
  Rpc.make("connectApollo", {
    payload: { apiKey: Schema.String },
    success: ApolloStatus,
    error: RpcError,
  }),
  /** Also drops the org's cached enrichment data. */
  Rpc.make("disconnectApollo", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("getClayStatus", { payload: {}, success: ClayStatus, error: RpcError }),
  Rpc.make("connectClay", {
    payload: {
      tableWebhookUrl: Schema.String,
      apiKey: Schema.optional(NullStr),
      newRowConceptId: Schema.optional(NullStr),
      newRowMapping: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    },
    success: ClayStatus,
    error: RpcError,
  }),
  Rpc.make("disconnectClay", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("getGoogleStatus", { payload: {}, success: GoogleStatus, error: RpcError }),
  /** Starts the caller's own Google OAuth; open `url` in a browser signed in as them.
   *  `capabilities` narrows the enabled ones; none = all enabled. */
  Rpc.make("startGoogleConnect", {
    payload: {
      returnTo: Schema.optional(NullStr),
      capabilities: Schema.optional(Schema.Array(Schema.String)),
    },
    success: OAuthStart,
    error: RpcError,
  }),
  Rpc.make("disconnectGoogle", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("getSlackStatus", { payload: {}, success: SlackStatus, error: RpcError }),
  /** Admin: the workspace bot install. */
  Rpc.make("startSlackConnect", {
    payload: { returnTo: Schema.optional(NullStr) },
    success: OAuthStart,
    error: RpcError,
  }),
  /** The caller's own Slack user token (the bot must be installed). */
  Rpc.make("startSlackUserConnect", {
    payload: { returnTo: Schema.optional(NullStr) },
    success: OAuthStart,
    error: RpcError,
  }),
  /** Admin: also disconnects every member's user token. */
  Rpc.make("disconnectSlack", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("disconnectSlackUser", { payload: {}, success: Schema.Void, error: RpcError }),
  Rpc.make("getIntegrationSettings", {
    payload: {},
    success: IntegrationSettingsState,
    error: RpcError,
  }),
  /** Admin. INVALID_FIELD / INVALID_VALUE (message = the key), MISSING_FIELDS. */
  Rpc.make("updateIntegrationSettings", {
    payload: IntegrationSettingsPatch,
    success: IntegrationSettingsState,
    error: RpcError,
  }),
) {}

// ── client ────────────────────────────────────────────────────────────────────

/**
 * `value` with every `undefined`-valued property removed, through nested plain
 * objects and arrays. Anything else (Date, Uint8Array, class instances) is
 * returned as-is.
 *
 * WHY: Effect 4's JSON codec encodes a PRESENT `undefined` property as `null`.
 * Across this contract `null` is a real value — "clear it", "no subject" — and
 * absence means "leave it" / "no filter". So `{ subjectId: undefined }` reached
 * the server as "only tasks with NO record", and `task update --title x` sent
 * `description: undefined` and wiped the description. TypeScript treats an
 * undefined property as absent; stripping before encoding makes the wire agree.
 *
 * Consequence: a REQUIRED key holding `undefined` (only `Opaque`-typed ones can —
 * `SidebarCondition.value`, `SetFieldAction.value`) is now missing and fails to
 * encode, client-side, before anything is written. Pass `null` there.
 */
export const stripUndefined = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(stripUndefined) as T
  if (value === null || typeof value !== "object") return value
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = stripUndefined(v)
  return out as T
}

/**
 * `RpcClient.make(KahunaRpcs)` with `stripUndefined` applied to every payload —
 * the only way a client in this repo should be built (see `stripUndefined`).
 */
export const makeKahunaClient = Effect.map(RpcClient.make(KahunaRpcs), (client) => {
  const wrapped: Record<string, unknown> = {}
  for (const [tag, fn] of Object.entries(client as Record<string, unknown>)) {
    wrapped[tag] =
      typeof fn === "function"
        ? (payload: unknown, ...rest: ReadonlyArray<unknown>) =>
            (fn as (...a: ReadonlyArray<unknown>) => unknown)(stripUndefined(payload), ...rest)
        : fn
  }
  return wrapped as typeof client
})
