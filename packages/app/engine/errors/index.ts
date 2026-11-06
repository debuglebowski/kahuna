import { Schema } from "effect"

/**
 * The engine's typed error ADT. All are `Schema.TaggedError` so they carry a
 * `_tag`, are serializable across the (future) RPC boundary, and can be
 * exhaustively matched by the web layer's error->HTTP mapping.
 */

export class VersionConflict extends Schema.TaggedError<VersionConflict>()("VersionConflict", {
  recordVersionId: Schema.String,
  expected: Schema.Number,
  actual: Schema.Number,
}) {}

export class RecordVersionNotFound extends Schema.TaggedError<RecordVersionNotFound>()(
  "RecordVersionNotFound",
  {
    recordVersionId: Schema.String,
  },
) {}

export class ConceptNotFound extends Schema.TaggedError<ConceptNotFound>()("ConceptNotFound", {
  concept: Schema.String,
}) {}

export class ConceptNameConflict extends Schema.TaggedError<ConceptNameConflict>()(
  "ConceptNameConflict",
  { name: Schema.String },
) {}

export class FieldConfigInvalid extends Schema.TaggedError<FieldConfigInvalid>()(
  "FieldConfigInvalid",
  { conceptId: Schema.String, name: Schema.String, reason: Schema.String },
) {}

export class FieldNameConflict extends Schema.TaggedError<FieldNameConflict>()(
  "FieldNameConflict",
  {
    conceptId: Schema.String,
    name: Schema.String,
  },
) {}

export class FieldNotFound extends Schema.TaggedError<FieldNotFound>()("FieldNotFound", {
  fieldId: Schema.String,
}) {}

export class LabelNotFound extends Schema.TaggedError<LabelNotFound>()("LabelNotFound", {
  labelId: Schema.String,
}) {}

export class LabelNameConflict extends Schema.TaggedError<LabelNameConflict>()(
  "LabelNameConflict",
  { name: Schema.String },
) {}

export class FieldValidationError extends Schema.TaggedError<FieldValidationError>()(
  "FieldValidationError",
  { message: Schema.String, field: Schema.optional(Schema.String) },
) {}

export class ConceptInUse extends Schema.TaggedError<ConceptInUse>()("ConceptInUse", {
  concept: Schema.String,
  instanceCount: Schema.Number,
}) {}

/** A field can't be hard-deleted while relation edges still reference it. */
export class FieldInUse extends Schema.TaggedError<FieldInUse>()("FieldInUse", {
  field: Schema.String,
  relationCount: Schema.Number,
}) {}

/** A record version can't be hard-deleted while relation edges still reference it. */
export class RecordVersionInUse extends Schema.TaggedError<RecordVersionInUse>()(
  "RecordVersionInUse",
  {
    recordVersionId: Schema.String,
    relationCount: Schema.Number,
  },
) {}

export class IllegalTransition extends Schema.TaggedError<IllegalTransition>()(
  "IllegalTransition",
  {
    field: Schema.String,
    from: Schema.String,
    to: Schema.String,
    allowed: Schema.Array(Schema.String),
  },
) {}

export class RelationTargetMismatch extends Schema.TaggedError<RelationTargetMismatch>()(
  "RelationTargetMismatch",
  { relationType: Schema.String, expected: Schema.String, actual: Schema.String },
) {}

export class RelationNotFound extends Schema.TaggedError<RelationNotFound>()("RelationNotFound", {
  relationId: Schema.String,
}) {}

export class OrgScopeViolation extends Schema.TaggedError<OrgScopeViolation>()(
  "OrgScopeViolation",
  {
    resource: Schema.String,
    id: Schema.String,
  },
) {}

/**
 * A role was offered to the wrong sort of actor — an automation role to a person, or
 * a people role to an automation. Typed rather than a die because the Roles UI can
 * surface it, and because a mis-assigned automation role is a privilege escalation
 * (the managed one holds a blanket `*`), not a programming slip.
 */
export class RoleKindMismatch extends Schema.TaggedError<RoleKindMismatch>()("RoleKindMismatch", {
  roleKind: Schema.String,
  message: Schema.String,
}) {}

export class AttachmentNotFound extends Schema.TaggedError<AttachmentNotFound>()(
  "AttachmentNotFound",
  { attachmentId: Schema.String },
) {}

/** Upload exceeded `MAX_UPLOAD_BYTES`. Raised before the blob write, so nothing
 *  is stored — the route buffers the whole body in memory, hence the cap. */
export class AttachmentTooLarge extends Schema.TaggedError<AttachmentTooLarge>()(
  "AttachmentTooLarge",
  { sizeBytes: Schema.Number, maxBytes: Schema.Number },
) {}

export class AttachmentVersionNotFound extends Schema.TaggedError<AttachmentVersionNotFound>()(
  "AttachmentVersionNotFound",
  { attachmentId: Schema.String, n: Schema.Number },
) {}

/** A version operation the file or version's state forbids — the latest can't be
 *  archived or deleted on its own, only an archived version can be deleted,
 *  widget files and archived files take no new versions. `message` is shown. */
export class AttachmentVersionRefused extends Schema.TaggedError<AttachmentVersionRefused>()(
  "AttachmentVersionRefused",
  { attachmentId: Schema.String, message: Schema.String },
) {}

export class EventCorruption extends Schema.TaggedError<EventCorruption>()("EventCorruption", {
  reason: Schema.String,
  eventId: Schema.Number,
}) {}

// ── versioning ──────────────────────────────────────────────────────────────

export class RecordNotFound extends Schema.TaggedError<RecordNotFound>()("RecordNotFound", {
  recordId: Schema.String,
}) {}

/** A published version is frozen: it can't be edited, re-published, or have its
 *  links changed. Raised only on a versioned concept whose `editReach` is `draft`
 *  — under `any`, published versions are amendable and this never fires for an
 *  edit (it still guards re-publish). */
export class VersionFrozen extends Schema.TaggedError<VersionFrozen>()("VersionFrozen", {
  recordVersionId: Schema.String,
}) {}

/** The draft awaits an approver's sign-off and is locked (edit, discard, re-request
 *  refused) until approved, rejected or withdrawn. */
export class VersionPendingApproval extends Schema.TaggedError<VersionPendingApproval>()(
  "VersionPendingApproval",
  { recordVersionId: Schema.String },
) {}

/** Only the approver named on the request may approve or reject it. */
export class NotTheApprover extends Schema.TaggedError<NotTheApprover>()("NotTheApprover", {
  recordVersionId: Schema.String,
}) {}

/** A publish / approval request / info edit carries invalid release metadata:
 *  missing change kind or approver, self-approval, a taken name, a bad date. The
 *  prose `message` is user-facing. */
export class VersionReleaseInvalid extends Schema.TaggedError<VersionReleaseInvalid>()(
  "VersionReleaseInvalid",
  { message: Schema.String, recordVersionId: Schema.optional(Schema.String) },
) {}

/** Only one draft may be open per record at a time — publish or discard it first. */
export class DraftAlreadyExists extends Schema.TaggedError<DraftAlreadyExists>()(
  "DraftAlreadyExists",
  { recordId: Schema.String, draftInstanceId: Schema.String },
) {}

/** A reference can't pin to a draft (or otherwise non-published) version. */
export class RelationPinToDraft extends Schema.TaggedError<RelationPinToDraft>()(
  "RelationPinToDraft",
  { versionId: Schema.String },
) {}

/** A general reference can't resolve a record that has no published version yet
 *  (a brand-new record is not referenceable until its first publish). */
export class RecordNotPublished extends Schema.TaggedError<RecordNotPublished>()(
  "RecordNotPublished",
  {
    recordId: Schema.String,
  },
) {}

/** Versioning can't be disabled on a concept while records hold >1 version or an
 *  open draft — that would orphan versions with no defined "latest". */
export class VersioningInUse extends Schema.TaggedError<VersioningInUse>()("VersioningInUse", {
  conceptId: Schema.String,
  multiVersionItemCount: Schema.Number,
}) {}

/** A single-record concept can hold only ONE record. Raised two ways: creating a
 *  second record on one, and switching the flag on while >1 live record exists
 *  (which one would survive is not ours to guess — archive the rest first). */
export class SingleRecordConflict extends Schema.TaggedError<SingleRecordConflict>()(
  "SingleRecordConflict",
  { conceptId: Schema.String, liveItemCount: Schema.Number },
) {}

/** The sole record of a single-record concept can't be archived or purged — the
 *  concept guarantees it always exists. Turn the flag off first, or delete the
 *  whole concept (which cascades to the record at the use-case layer). */
export class SingleRecordProtected extends Schema.TaggedError<SingleRecordProtected>()(
  "SingleRecordProtected",
  { conceptId: Schema.String, recordVersionId: Schema.String },
) {}

export class SidebarViewNotFound extends Schema.TaggedError<SidebarViewNotFound>()(
  "SidebarViewNotFound",
  { id: Schema.String },
) {}

/** The last shared (Default) view can't be deleted — the list must never empty. */
export class SidebarViewProtected extends Schema.TaggedError<SidebarViewProtected>()(
  "SidebarViewProtected",
  { id: Schema.String },
) {}

export class DashboardNotFound extends Schema.TaggedError<DashboardNotFound>()(
  "DashboardNotFound",
  { id: Schema.String },
) {}

/** The last shared dashboard can't be deleted — the home (`/`) must never empty. */
export class DashboardProtected extends Schema.TaggedError<DashboardProtected>()(
  "DashboardProtected",
  { id: Schema.String },
) {}

/** Optimistic-concurrency conflict: the dashboard was edited elsewhere since the
 *  caller loaded it (its `updatedAt` moved). The caller should reload + retry. */
export class DashboardConflict extends Schema.TaggedError<DashboardConflict>()(
  "DashboardConflict",
  { id: Schema.String },
) {}

// ── annotation layer (notes/tasks) ──────────────────────────────────────────

export class AnnotationNotFound extends Schema.TaggedError<AnnotationNotFound>()(
  "AnnotationNotFound",
  { annotationId: Schema.String },
) {}

export class TaskStatusNotFound extends Schema.TaggedError<TaskStatusNotFound>()(
  "TaskStatusNotFound",
  { statusId: Schema.String },
) {}

export class TaskStatusNameConflict extends Schema.TaggedError<TaskStatusNameConflict>()(
  "TaskStatusNameConflict",
  { name: Schema.String },
) {}

/** A task status can't be archived while live tasks still reference it, or if it
 *  is the last status of its kind (default / the only `done`). */
export class TaskStatusInUse extends Schema.TaggedError<TaskStatusInUse>()("TaskStatusInUse", {
  statusId: Schema.String,
  taskCount: Schema.Number,
  reason: Schema.String,
}) {}

export class TaskPriorityNotFound extends Schema.TaggedError<TaskPriorityNotFound>()(
  "TaskPriorityNotFound",
  { priorityId: Schema.String },
) {}

export class TaskPriorityNameConflict extends Schema.TaggedError<TaskPriorityNameConflict>()(
  "TaskPriorityNameConflict",
  { name: Schema.String },
) {}

/** A task priority can't be archived while live tasks still reference it. */
export class TaskPriorityInUse extends Schema.TaggedError<TaskPriorityInUse>()(
  "TaskPriorityInUse",
  { priorityId: Schema.String, taskCount: Schema.Number },
) {}

export class AnnotationFieldNotFound extends Schema.TaggedError<AnnotationFieldNotFound>()(
  "AnnotationFieldNotFound",
  { fieldId: Schema.String },
) {}

export class AnnotationFieldNameConflict extends Schema.TaggedError<AnnotationFieldNameConflict>()(
  "AnnotationFieldNameConflict",
  { annotationType: Schema.String, name: Schema.String },
) {}

export class AnnotationFieldConfigInvalid extends Schema.TaggedError<AnnotationFieldConfigInvalid>()(
  "AnnotationFieldConfigInvalid",
  { annotationType: Schema.String, name: Schema.String, reason: Schema.String },
) {}

export class AutomationNotFound extends Schema.TaggedError<AutomationNotFound>()(
  "AutomationNotFound",
  { automationId: Schema.String },
) {}

/** A trigger or action document that no vocabulary entry accepts (an unknown
 *  kind, a schedule with no cadence, a `setField` with no field). Raised at the
 *  service boundary so a bad rule can never be persisted.
 *
 *  The field is `message`, not `reason`, so the prose survives the trip to the
 *  client: `toRpcError` passes a real `.message` through verbatim but replaces a
 *  fieldless error's JSON-dump message with a humanized tag. Named `reason` this
 *  used to reach the editor as "Internal error" — every one of these strings was
 *  written for a user and none of them arrived. */
export class AutomationInvalid extends Schema.TaggedError<AutomationInvalid>()(
  "AutomationInvalid",
  { message: Schema.String },
) {}

/** A connector-managed concept (Linear ticket, Gmail email, …) owns its own
 *  schema + record versions via integration sync; user-initiated mutations (rename,
 *  add/remove field, create/edit/delete record version) are rejected. The sync path
 *  itself doesn't go through the guarded use-cases, so it's unaffected. */
export class ManagedConceptReadonly extends Schema.TaggedError<ManagedConceptReadonly>()(
  "ManagedConceptReadonly",
  { concept: Schema.String, managedBy: Schema.String },
) {}

/**
 * A use-case-level access refusal for a resource with no natural entity to
 * resolve first — an org-level task/note, a widget's file bucket — where the
 * record/concept read gate (`assertSubjectReadable`, `getRecord`) has nothing
 * to delegate to. The RPC boundary's own `requireAction` throws its own
 * `RpcError` and never reaches use-case code; this is for the use-cases that
 * are ALSO reachable off the RPC path (`uploadAttachment`'s plain-HTTP route),
 * so both paths refuse the same way through the same `ERROR_MAP` entry.
 */
export class AccessDenied extends Schema.TaggedError<AccessDenied>()("AccessDenied", {
  resourceType: Schema.String,
  action: Schema.String,
}) {}

export type EngineError =
  | VersionConflict
  | ManagedConceptReadonly
  | RecordVersionNotFound
  | ConceptNotFound
  | ConceptNameConflict
  | ConceptInUse
  | FieldInUse
  | RecordVersionInUse
  | FieldConfigInvalid
  | FieldNameConflict
  | FieldNotFound
  | FieldValidationError
  | LabelNotFound
  | LabelNameConflict
  | IllegalTransition
  | RelationTargetMismatch
  | RelationNotFound
  | OrgScopeViolation
  | AttachmentNotFound
  | AttachmentTooLarge
  | AttachmentVersionNotFound
  | AttachmentVersionRefused
  | EventCorruption
  | RecordNotFound
  | VersionFrozen
  | VersionPendingApproval
  | NotTheApprover
  | VersionReleaseInvalid
  | DraftAlreadyExists
  | RelationPinToDraft
  | RecordNotPublished
  | VersioningInUse
  | SingleRecordConflict
  | SingleRecordProtected
  | SidebarViewNotFound
  | SidebarViewProtected
  | DashboardNotFound
  | DashboardProtected
  | DashboardConflict
  | AnnotationNotFound
  | TaskStatusNotFound
  | TaskStatusNameConflict
  | TaskStatusInUse
  | TaskPriorityNotFound
  | TaskPriorityNameConflict
  | TaskPriorityInUse
  | AnnotationFieldNotFound
  | AnnotationFieldNameConflict
  | AnnotationFieldConfigInvalid
  | AutomationNotFound
  | AutomationInvalid
  | AccessDenied
