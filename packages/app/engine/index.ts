// Pure core

export {
  BlobError,
  BlobStore,
  type BlobStoreApi,
  bytesStream,
  collectBytes,
} from "./blob/BlobStore"
export { LocalFsBlobStore } from "./blob/local"
export {
  DEFAULT_DECAY_BANDS,
  type DecayBand,
  type DecayParams,
  type DecayResult,
  decay,
} from "./computed/decay"
export {
  DEFAULT_WINDOW_DAYS,
  type MomentumLabel,
  type MomentumParams,
  type MomentumResult,
  momentum,
} from "./computed/momentum"
export {
  ACCESS_ACTIONS,
  type AccessAction,
  type AccessCondition,
  type AccessResource,
  type AccessResourceType,
  type AccessRule,
  decide,
  decideRecord,
  ENFORCED_ACTIONS,
  type ExplainLayer,
  type ExplainResult,
  emptyPolicy,
  explainDecision,
  LAYER_0_PRECEDENCE,
  layer0Rules,
  matchesCondition,
  type PolicySet,
  recordRulesForConcept,
  rulesFor,
  tiersOf,
  unrestrictedPolicy,
} from "./domain/access"
export {
  type CompiledFilter,
  compileRecordFilter,
  filterFragment,
} from "./domain/accessSql"
export {
  extractMentions,
  MAX_MENTIONS_PER_DOC,
  MENTION_KINDS,
  type MentionKind,
  type MentionRef as MentionTargetRef,
} from "./domain/mentions"
export {
  deriveRichText,
  isRichText,
  MAX_RICHTEXT_CHARS,
  type RichTextValue,
  richTextWalk,
} from "./domain/richtext"
export * from "./domain/types"
export { scopeCanReadConcept } from "./domain/visibility"
export * from "./errors"
export { EngineLive, type EngineServices } from "./layers"
export { foldEvents, foldUntil } from "./projection/fold"
export { applyEvent, type FoldState } from "./projection/reducer"
export { type AccessRole, AccessRoleService, BUILTIN_ROLES } from "./services/AccessRoleService"
export {
  type AddAnnotationFieldInput,
  AnnotationFieldService,
} from "./services/AnnotationFieldService"
export { AnnotationService, type ListTasksFilter } from "./services/AnnotationService"
export {
  type AddVersionInput,
  AttachmentService,
  type ListFilesFilter,
  MAX_UPLOAD_BYTES,
  sweepExpiredStaged,
  type UploadInput,
  type UploadOwner,
} from "./services/AttachmentService"
export {
  AutomationService,
  nextRunAfter,
  RATE_CAP_PER_MIN,
} from "./services/AutomationService"
export {
  BLOB_DELETE_JOB,
  BLOB_DELETE_MAX_ATTEMPTS,
  blobDeleteDedupeKey,
  blobDeleteHandler,
} from "./services/attachmentSql"
export { ComputedFields } from "./services/ComputedFields"
export { ConceptService } from "./services/ConceptService"
export {
  DashboardService,
  defaultHomeBody,
  isEmptyDashboardBody,
} from "./services/DashboardService"
export {
  type AppendInput,
  EVENT_CHANNEL,
  type EventEnvelope,
  EventStore,
} from "./services/EventStore"
export { type AddFieldInput, FieldService } from "./services/FieldService"
export {
  BUILTIN_GRAPH_NODE_IDS,
  type GraphLayoutPositions,
  GraphLayoutService,
  type GraphStyleDoc,
} from "./services/GraphLayoutService"
export {
  backoffMs,
  claimJobs,
  completeJob,
  type EnqueueJob,
  enqueueJob,
  failJob,
  type Job,
  JobFatal,
  type JobHandler,
  JobRetry,
  type JobStatus,
  type ListJobsFilter,
  listJobs,
  type RunJobsResult,
  requeueJob,
  runJobsOnce,
} from "./services/jobs"
export { LabelService } from "./services/LabelService"
export { MemberService } from "./services/MemberService"
export { type Backlink, MentionService } from "./services/MentionService"
// Services
export { OrgContext, type OrgScope, type ScopeRole } from "./services/OrgContext"
export { type OrgSettings, OrgSettingsService } from "./services/OrgSettingsService"
export { PolicyService } from "./services/PolicyService"
export { type FindRecordsInput, QueryService } from "./services/QueryService"
export { RecordService } from "./services/RecordService"
export { type CreateRelationInput, RelationService } from "./services/RelationService"
export { SidebarViewService } from "./services/SidebarViewService"
// Infrastructure
export { healthCheck, PgLive } from "./services/Sql"
export { TaskPriorityService, type TaskPrioritySpec } from "./services/TaskPriorityService"
export { TaskStatusService, type TaskStatusSpec } from "./services/TaskStatusService"
