import {
  type AccessActionName,
  type AccessCondition,
  type AccessResourceType,
  type ApolloStatus,
  type ApprovalPolicy,
  type AutomationAction,
  type AutomationTrigger,
  type ClayStatus,
  type DashboardBody,
  type EditReach,
  type FailedSyncJob,
  type FieldConfig,
  type FieldKind,
  type GoogleStatus,
  type GraphLayout,
  type GraphStyle,
  type IntegrationSettingsPatch,
  type IntegrationSettingsState,
  type LinearStatus,
  layerRpcProtocolHttp,
  MAX_UPLOAD_BYTES,
  type MentionTarget,
  makeKahunaClient,
  type OAuthStart,
  type PosthogRegion,
  type PosthogStatus,
  type RecordSyncState,
  type RecordViewLayout,
  type RecordViewPrefsBody,
  type RichTextEnvelope,
  type SidebarCondition,
  type SidebarViewBody,
  type SlackStatus,
  type SyncBinding,
  type SyncConflict,
  type SyncMapping,
  type SyncPickChange,
  type SyncPreviewRow,
  type SyncRemoteItem,
  type SyncScope,
  type TaskSource,
  type TaskStatusCategory,
  UPLOAD_NOTE_HEADER,
  uploadHeaders,
  type ZeroStatus,
} from "@kahunalabs/contract"
import { Context, Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcSerialization } from "effect/rpc"

export type {
  AccessActionName,
  AccessCondition,
  AccessResourceType,
  AccessRole,
  AccessRule,
  AnnotationField,
  AnnotationType,
  ApolloStatus,
  ApprovalPolicy,
  Attachment,
  AttachmentVersion,
  Automation,
  AutomationAction,
  AutomationDryRun,
  AutomationRun,
  AutomationTrigger,
  BacklinkRef,
  CapabilityInfo,
  CapabilityIntegration,
  CapabilityStatus,
  ClayStatus,
  Concept,
  ConceptGraph,
  ConceptGraphEdge,
  ConceptGraphNode,
  Dashboard,
  DashboardBody,
  DashboardGroup,
  DashboardNode,
  DashboardWidget,
  DeactivatedMember,
  EditReach,
  EffectiveAccess,
  ExplainAccess,
  FailedSyncJob,
  FeedItem,
  Field,
  FieldConfig,
  FieldKind,
  FileRef,
  GoogleStatus,
  GraphLayout,
  GraphStyle,
  IntegrationOverrides,
  IntegrationSettings,
  IntegrationSettingsPatch,
  IntegrationSettingsState,
  KmRecord,
  Label,
  LinearStatus,
  MentionKind,
  MentionRef,
  MentionTarget,
  Note,
  OAuthStart,
  PosthogRegion,
  PosthogStatus,
  RecordDetail,
  RecordPick,
  RecordSyncState,
  RecordVersion,
  RecordViewLayout,
  RecordViewPrefs,
  RecordViewPrefsBody,
  RecordViewTile,
  RelatedRecord,
  Relation,
  RichTextEnvelope,
  SidebarCondition,
  SidebarSection,
  SidebarView,
  SidebarViewBody,
  SlackStatus,
  SyncBinding,
  SyncConflict,
  SyncMapping,
  SyncPickChange,
  SyncPreviewRow,
  SyncRemoteItem,
  SyncScope,
  Task,
  TaskPriority,
  TaskRecord,
  TaskSource,
  TaskStatus,
  TaskStatusCategory,
  TaskSubjectRef,
  VersionRelease,
  VersionStatus,
  ZeroStatus,
} from "@kahunalabs/contract"

/** Release text sent on publish / info edits (each optional; null clears). */
export interface ReleaseInput {
  readonly name?: string | null
  readonly note?: string | null
  /** YYYY-MM-DD. */
  readonly effectiveDate?: string | null
}

/** Who a new upload belongs to: a record, or a Files widget's own bucket
 *  (`shared: false` hides it from org-scope widgets). Mirrors the engine's
 *  `UploadOwner` — the two upload routes take exactly one of these. */
/**
 * The upload route for an owner. `/api/records/`, NOT `/api/items/`:
 * the vocabulary rename moved the route (router.ts) and once left this call site
 * behind, so every upload from the app 404'd — a URL string is invisible to the
 * typechecker, hence a pure function with a test (api-upload.test.ts).
 */
export const uploadUrlFor = (owner: FileOwner): string =>
  "recordId" in owner
    ? `/api/records/${owner.recordId}/attachments${owner.fieldId ? `?field=${encodeURIComponent(owner.fieldId)}` : ""}`
    : `/api/buckets/${owner.bucketId}/attachments?shared=${owner.shared === false ? "false" : "true"}`

/** Where a new version of a record file is uploaded (router.ts). */
export const fileVersionUploadUrl = (id: string): string => `/api/attachments/${id}/versions`

export type FileOwner =
  /** `fieldId` = upload straight into that file property of the record. */
  | { readonly recordId: string; readonly fieldId?: string }
  | { readonly bucketId: string; readonly shared?: boolean }

/** The server's cap, in MB, for the one message the user can act on. Derived from
 *  the contract's `MAX_UPLOAD_BYTES` — the same constant the engine enforces. */
export const MAX_UPLOAD_MB = MAX_UPLOAD_BYTES / (1024 * 1024)

/**
 * POST one file as the raw request body (see `uploadRoute` in server/router.ts —
 * the server streams it to storage instead of buffering a multipart form). An
 * over-cap file is refused HERE, before 100+ MB crosses the network only to be
 * answered with a 413.
 */
const postFile = async (
  url: string,
  file: File,
  extraHeaders: Record<string, string> = {},
): Promise<Response> => {
  const tooLarge = () => new Error(`"${file.name}" is too large — the limit is ${MAX_UPLOAD_MB} MB`)
  if (file.size > MAX_UPLOAD_BYTES) throw tooLarge()
  const res = await fetch(url, {
    method: "POST",
    body: file,
    headers: { ...uploadHeaders(file), ...extraHeaders },
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (res.status === 413 || body?.error === "ATTACHMENT_TOO_LARGE") throw tooLarge()
    throw new Error(
      body?.error === "FILE_VERSION_REFUSED"
        ? "This file can't take a new version right now — reload and try again"
        : body?.error
          ? `Upload failed: ${body.error}`
          : "Upload failed",
    )
  }
  return res
}

/** Computed-field shapes (carried inside a record version's `state`). */
export interface DecayValue {
  readonly days: number | null
  readonly band: "fresh" | "warm" | "cooling" | "cold"
}
export interface MomentumValue {
  readonly label: "heating" | "steady" | "cooling"
  readonly recent: number
  readonly prior: number
}

// Build the RPC client once: fetch transport + ndjson, pointed at /api/rpc.
const ProtocolLive = layerRpcProtocolHttp({ url: "/api/rpc" }).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(RpcSerialization.layerNdjson),
)

const makeClient = makeKahunaClient
type Client = Effect.Success<typeof makeClient>

class ApiClient extends Context.Service<ApiClient, Client>()("kahuna/ApiClient") {}

const runtime = ManagedRuntime.make(
  Layer.effect(ApiClient, makeClient).pipe(Layer.provide(ProtocolLive)),
)

const call = <A, E>(f: (client: Client) => Effect.Effect<A, E>): Promise<A> =>
  runtime.runPromise(Effect.flatMap(ApiClient, f))

type Fields = Record<string, unknown>

/** What build is running, and is a newer one published. See server/version.ts. */
export interface VersionInfo {
  readonly current: string
  readonly latest: string | null
  readonly updateAvailable: boolean
  readonly checkedAt: string | null
  readonly checkDisabled: boolean
}

/** Which sign-in methods the active org accepts. Never both false. */
export interface AuthMethods {
  readonly passwordEnabled: boolean
  readonly ssoEnabled: boolean
  /** Owners may use a password even when password sign-in is off. */
  readonly ownerPasswordFallback: boolean
}

/**
 * What the anonymous sign-in page gets: the toggles, plus the provider id that
 * lets the SSO button work with nothing typed. Null means the deployment could
 * not name a single org, and the email domain is the only routing key left. See
 * `PublicAuthMethods` in server/sso.ts for why that id is safe to hand out.
 */
export interface PublicAuthMethods extends AuthMethods {
  readonly ssoProviderId: string | null
}

export interface SsoProvider {
  readonly providerId: string
  readonly issuer: string
  readonly domain: string
  readonly clientId: string
  /** A secret is stored. The value itself is never sent to the client. */
  readonly hasSecret: boolean
  /** Declared in deployment config (`SSO_*`), so read-only in Settings. */
  readonly managed: boolean
}

export interface SsoProviderInput {
  readonly issuer: string
  readonly domain: string
  readonly clientId: string
  readonly clientSecret: string
}

export interface AuthConfig {
  readonly methods: AuthMethods
  readonly provider: SsoProvider | null
  /** Redirect URI to register at the IdP — server-computed, never guessed. */
  readonly callbackUrl: string
  /** The caller is the org owner. Admins get this read-only. */
  readonly canEdit: boolean
  /**
   * Roles come from the identity provider (deployment config): sign-in is SSO only,
   * whatever `methods` (the stored setting, used again with the mode off) says.
   */
  readonly idpRolesManaged?: boolean
}

/**
 * Server error codes → something an operator can act on. The handlers return
 * bare codes (see server/sso.ts); anything unmapped falls through to the code
 * itself rather than a generic message, so an unexpected one is still legible.
 */
const AUTH_CONFIG_ERRORS: Record<string, string> = {
  FORBIDDEN: "Only the organization owner can change authentication settings.",
  MISSING_FIELDS: "Fill in every field.",
  INVALID_ISSUER: "The issuer must be a valid URL.",
  ISSUER_MUST_BE_HTTPS: "The issuer must use https.",
  INVALID_DOMAIN: "Enter bare domains (e.g. acme.com), not emails or URLs.",
  NO_SIGN_IN_METHOD: "At least one sign-in method must stay enabled.",
  OWNER_FALLBACK_NEEDS_SSO: "Turn single sign-on on before removing owner password access.",
  NO_SSO_PROVIDER: "Configure an identity provider before enabling SSO.",
  REGISTER_FAILED: "The identity provider could not be reached.",
  SSO_MANAGED_BY_DEPLOYMENT:
    "This provider is set in the deployment configuration. Change it there.",
}

const authConfigError = (code?: string, message?: string): string => {
  const base = AUTH_CONFIG_ERRORS[code ?? ""] ?? code ?? "Request failed"
  return message ? `${base} (${message})` : base
}

/** A sync route refused because the org turned that connector's sync off. */
const syncError = async (res: Response, name: string): Promise<Error> => {
  const body = (await res.json().catch(() => null)) as { error?: string } | null
  return new Error(
    body?.error === "SYNC_DISABLED"
      ? `${name} sync is turned off for this organization.`
      : `Failed to sync ${name}`,
  )
}

/** `saveSyncMapping` / `previewSyncMapping` input (contract `SyncMappingInput`). */
export interface SyncMappingInput {
  readonly conceptId: string | null
  readonly fieldMap: Readonly<Record<string, string>>
  readonly matchKey: string | null
}

export interface GoogleThread {
  readonly id: string
  readonly subject: string | null
  readonly snippet: string | null
  readonly from_email: string | null
  readonly last_message_at: string | null
  readonly label_ids: ReadonlyArray<string>
}

export interface GoogleMessage {
  readonly id: string
  readonly subject: string | null
  readonly from_email: string | null
  readonly to_email: string | null
  readonly sent_at: string | null
  readonly snippet: string | null
  readonly body_text: string | null
  readonly body_html: string | null
  readonly label_ids: ReadonlyArray<string>
}

export type PosthogConnectInput = {
  readonly apiKey: string
  readonly region: PosthogRegion
  /** Required when region is "custom" (a self-hosted https origin). */
  readonly host?: string
  /** Optional — if omitted the first accessible project is bound. */
  readonly projectId?: string
}

export interface PosthogPerson {
  readonly distinct_id: string
  readonly person_id: string | null
  readonly email: string | null
  readonly name: string | null
  readonly event_count: number
  readonly first_seen_at: string | null
  readonly last_seen_at: string | null
  readonly synced_at: string | null
}

/** Analytics query — the `analytics` widget's config, with any record-derived
 *  filter already resolved to a concrete value by the caller. `metric: "custom"`
 *  sends `query` (raw provider query) instead of the structured knobs. */
export interface AnalyticsQueryInput {
  readonly provider?: "posthog"
  readonly metric: "active_users" | "event_count" | "custom"
  readonly interval: "day" | "week" | "month"
  readonly since: "7d" | "30d" | "90d"
  readonly query?: string | null
  readonly event?: string | null
  readonly breakdown?: string | null
  readonly recordProperty?: string | null
  readonly recordValue?: string | null
  readonly includePrior?: boolean
}

/** An analytics failure the widget renders inline. `message` is the server's
 *  error CODE; `detail` is the human part (a HogQL parse error, the columns a
 *  custom query actually returned) — the only debugging aid the author has. */
export class AnalyticsQueryError extends Error {
  constructor(
    code: string,
    readonly detail: string | null,
  ) {
    super(code)
    this.name = "AnalyticsQueryError"
  }
}

export interface AnalyticsSeries {
  readonly name: string
  readonly points: ReadonlyArray<{ readonly t: string; readonly value: number }>
}

export interface AnalyticsResult {
  readonly series: ReadonlyArray<AnalyticsSeries>
  readonly delta: { readonly cur: number; readonly prior: number } | null
}

/** Thrown by `connectZero` when the key sees several workspaces: pick one. */
export class ZeroWorkspaceChoice extends Error {
  readonly workspaces: ReadonlyArray<{ id: string; name: string }>
  constructor(workspaces: ReadonlyArray<{ id: string; name: string }>) {
    super("Pick the Zero workspace to sync")
    this.workspaces = workspaces
  }
}

export interface SlackChannel {
  readonly channelId: string
  readonly name: string | null
  readonly isPrivate: boolean
  readonly isArchived: boolean
}

export interface ApolloEnrichmentField {
  readonly key: string
  readonly label: string
}

/** A normalized Apollo person — a flat map of enrichment key → value. */
export type ApolloPerson = Readonly<Record<string, string | number | null>>

export interface ApolloEnrichResult {
  readonly ok: boolean
  readonly matched: boolean
  readonly updated: boolean
  readonly cached?: boolean
  readonly fields: ReadonlyArray<string>
  readonly enrichment?: ApolloPerson
}

export interface ApolloSearchResult {
  readonly people: ReadonlyArray<ApolloPerson>
  readonly pagination: {
    page?: number
    perPage?: number
    totalEntries?: number
    totalPages?: number
  } | null
}

export interface ApolloImportResult {
  readonly ok: boolean
  readonly created: ReadonlyArray<string>
  readonly skipped: number
  readonly errors: ReadonlyArray<{ index: number; code: string }>
}

/** Result of pushing a record version into Clay (async — enriched data returns later). */
export interface ClayEnrichResult {
  readonly ok: boolean
  /** Correlation id KM embeds in the row and Clay echoes on callback. */
  readonly jobId: string
}

/** Typed, end-to-end client — replaces the old hand-written fetch wrappers. */
export const api = {
  listConcepts: (opts?: { includeArchived?: boolean; withCounts?: boolean }) =>
    call((c) =>
      c.listConcepts({ includeArchived: opts?.includeArchived, withCounts: opts?.withCounts }),
    ),
  createConcept: (
    name: string,
    color?: string | null,
    access?: ReadonlyArray<{ roleId: string; view: boolean }>,
  ) => call((c) => c.createConcept({ name, color, access })),
  updateConcept: (
    id: string,
    patch: {
      name?: string
      pluralName?: string | null
      description: string | null
      icon?: string | null
      color?: string | null
      versioningEnabled?: boolean
      editReach?: EditReach
      approvalPolicy?: ApprovalPolicy
      staticLabelIds?: ReadonlyArray<string>
      defaultLabelIds?: ReadonlyArray<string>
    },
  ) =>
    call((c) =>
      c.updateConcept({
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
    ),
  setConceptRecordView: (id: string, recordView: RecordViewLayout | null) =>
    call((c) => c.setConceptRecordView({ id, recordView })),
  setConceptTaskSource: (id: string, taskSource: TaskSource | null) =>
    call((c) => c.setConceptTaskSource({ id, taskSource })),
  setConceptTitleField: (id: string, titleFieldId: string | null) =>
    call((c) => c.setConceptTitleField({ id, titleFieldId })),
  /** Set who may READ a concept's records. Admin-only; applied immediately (not
   *  part of the batched `updateConcept` save). */
  /** Toggle single-record mode. `fields` seeds the record created when switching
   *  on — pass the concept's required-field values, or the whole call rolls back. */
  setConceptSingleRecord: (
    conceptId: string,
    singleRecord: boolean,
    fields?: Record<string, unknown>,
    files?: Readonly<Record<string, ReadonlyArray<string>>>,
  ) => call((c) => c.setConceptSingleRecord({ conceptId, singleRecord, fields, files })),
  archiveConcept: (id: string) => call((c) => c.archiveConcept({ id })),
  restoreConcept: (id: string) => call((c) => c.restoreConcept({ id })),
  deleteConcept: (id: string) => call((c) => c.deleteConcept({ id })),
  listLabels: (opts?: { includeArchived?: boolean }) =>
    call((c) => c.listLabels({ includeArchived: opts?.includeArchived })),
  createLabel: (name: string, color?: string | null, primary?: boolean) =>
    call((c) => c.createLabel({ name, color, primary })),
  renameLabel: (id: string, patch: { name?: string; color?: string | null; primary?: boolean }) =>
    call((c) =>
      c.renameLabel({ id, name: patch.name, color: patch.color, primary: patch.primary }),
    ),
  archiveLabel: (id: string) => call((c) => c.archiveLabel({ id })),
  restoreLabel: (id: string) => call((c) => c.restoreLabel({ id })),
  deleteLabel: (id: string) => call((c) => c.deleteLabel({ id })),
  listFields: (conceptId: string, opts?: { includeArchived?: boolean }) =>
    call((c) => c.listFields({ conceptId, includeArchived: opts?.includeArchived })),
  getConceptGraph: () => call((c) => c.getConceptGraph()),
  getGraphLayout: () => call((c) => c.getGraphLayout()),
  saveGraphLayout: (positions: GraphLayout) => call((c) => c.saveGraphLayout({ positions })),
  getGraphStyle: () => call((c) => c.getGraphStyle()),
  saveGraphStyle: (style: GraphStyle) => call((c) => c.saveGraphStyle({ style })),
  getRecordGraphLayout: (recordId: string) => call((c) => c.getRecordGraphLayout({ recordId })),
  saveRecordGraphLayout: (recordId: string, positions: GraphLayout) =>
    call((c) => c.saveRecordGraphLayout({ recordId, positions })),
  addField: (input: {
    conceptId: string
    name: string
    kind: FieldKind
    config?: FieldConfig
    formula?: string
    icon?: string | null
  }) => call((c) => c.addField(input)),
  updateField: (input: {
    id: string
    name?: string
    config?: FieldConfig
    formula?: string | null
    icon?: string | null
  }) => call((c) => c.updateField(input)),
  archiveField: (id: string) => call((c) => c.archiveField({ id })),
  restoreField: (id: string) => call((c) => c.restoreField({ id })),
  deleteField: (id: string) => call((c) => c.deleteField({ id })),
  reorderFields: (conceptId: string, orders: ReadonlyArray<{ id: string; position: number }>) =>
    call((c) => c.reorderFields({ conceptId, orders })),
  listRecords: (conceptId: string, opts?: { includeArchived?: boolean }) =>
    call((c) => c.listRecords({ conceptId, includeArchived: opts?.includeArchived })),
  getRecord: (id: string) => call((c) => c.getRecord({ id })),
  getSingleRecord: (conceptId: string) => call((c) => c.getSingleRecord({ conceptId })),
  getChanged: () => call((c) => c.getChanged()),
  listEvents: (input?: { conceptId?: string | null; since?: number; limit?: number }) =>
    call((c) =>
      c.listEvents({ conceptId: input?.conceptId, since: input?.since, limit: input?.limit }),
    ),
  /** `files`: file-property values as STAGED upload ids (`stageFile`). */
  createRecord: (
    conceptId: string,
    fields: Fields,
    files?: Readonly<Record<string, ReadonlyArray<string>>>,
  ) => call((c) => c.createRecord({ conceptId, fields, ...(files ? { files } : {}) })),
  updateRecord: (id: string, expectedVersion: number, patch: Fields) =>
    call((c) => c.updateRecord({ id, expectedVersion, patch })),
  transitionRecord: (id: string, expectedVersion: number, field: string, to: string) =>
    call((c) => c.transitionRecord({ id, expectedVersion, field, to })),
  archiveRecordVersion: (id: string, expectedVersion: number) =>
    call((c) => c.archiveRecordVersion({ id, expectedVersion })),
  restoreRecordVersion: (id: string, expectedVersion: number) =>
    call((c) => c.restoreRecordVersion({ id, expectedVersion })),
  deleteRecordVersion: (id: string) => call((c) => c.deleteRecordVersion({ id })),
  // ── versioning ──────────────────────────────────────────────────────────────
  listVersions: (recordId: string) => call((c) => c.listVersions({ recordId })),
  newVersion: (recordId: string) => call((c) => c.newVersion({ recordId })),
  /** Publish a draft — or, with `approverId`, request approval (the result is
   *  then still a draft, with `release.pending` set). */
  publishVersion: (
    id: string,
    expectedVersion: number,
    release: ReleaseInput & { readonly approverId?: string | null } = {},
  ) => call((c) => c.publishVersion({ id, expectedVersion, ...release })),
  approveVersion: (id: string) => call((c) => c.approveVersion({ id })),
  rejectVersion: (id: string, reason?: string | null) =>
    call((c) => c.rejectVersion({ id, reason })),
  withdrawApproval: (id: string) => call((c) => c.withdrawApproval({ id })),
  /** Backfill release info on a published version (only keys sent change). */
  setVersionInfo: (
    id: string,
    info: ReleaseInput & {
      readonly attributedAuthor?: string | null
      readonly attributedApprover?: string | null
    },
  ) => call((c) => c.setVersionInfo({ id, ...info })),
  /** Add a pre-Kahuna Document History row before the first version (newest first). */
  importHistoricalVersion: (input: {
    readonly recordId: string
    readonly name: string
    readonly effectiveDate: string
    readonly note?: string | null
    readonly attributedAuthor?: string | null
    readonly attributedApprover?: string | null
  }) => call((c) => c.importHistoricalVersion(input)),
  discardDraft: (id: string) => call((c) => c.discardDraft({ id })),
  archiveRecord: (recordId: string) => call((c) => c.archiveRecord({ recordId })),
  restoreRecord: (recordId: string) => call((c) => c.restoreRecord({ recordId })),
  searchRecords: (conceptId: string, query?: string, limit?: number) =>
    call((c) => c.searchRecords({ conceptId, query, limit })),
  createRelation: (input: {
    fieldId: string
    fromId: string
    toRecordId?: string
    toVersionId?: string
    toId?: string
    properties?: Fields
  }) => call((c) => c.createRelation(input)),
  removeRelation: (relationId: string) => call((c) => c.removeRelation({ relationId })),
  listViews: () => call((c) => c.listViews()),
  createView: (input: {
    name: string
    icon?: string | null
    scope: "personal" | "org"
    body: SidebarViewBody
  }) => call((c) => c.createView(input)),
  updateView: (input: {
    id: string
    name?: string
    icon?: string | null
    hidden?: boolean
    scope?: "personal" | "org"
    body?: SidebarViewBody
  }) => call((c) => c.updateView(input)),
  deleteView: (id: string) => call((c) => c.deleteView({ id })),
  reorderViews: (orders: ReadonlyArray<{ id: string; position: number }>) =>
    call((c) => c.reorderViews({ orders })),
  listDashboards: () => call((c) => c.listDashboards()),
  listAllDashboards: () => call((c) => c.listAllDashboards()),
  listRecordDashboards: (conceptId: string) => call((c) => c.listRecordDashboards({ conceptId })),
  createDashboard: (input: {
    name: string
    icon?: string | null
    scope: "personal" | "org"
    body: DashboardBody
    kind?: "page" | "record"
    conceptId?: string | null
  }) => call((c) => c.createDashboard(input)),
  updateDashboard: (input: {
    id: string
    name?: string
    icon?: string | null
    hidden?: boolean
    scope?: "personal" | "org"
    body?: DashboardBody
    conceptId?: string | null
    expectedUpdatedAt?: Date
  }) => call((c) => c.updateDashboard(input)),
  deleteDashboard: (id: string) => call((c) => c.deleteDashboard({ id })),
  reorderDashboards: (orders: ReadonlyArray<{ id: string; position: number }>) =>
    call((c) => c.reorderDashboards({ orders })),
  // ── annotation layer: notes ───────────────────────────────────────────────────
  listNotes: (subjectId: string, opts?: { includeArchived?: boolean }) =>
    call((c) => c.listNotes({ subjectId, includeArchived: opts?.includeArchived })),
  createNote: (subjectId: string | null, body: string, customFields?: Fields) =>
    call((c) => c.createNote({ subjectId, body, customFields })),
  updateNote: (
    id: string,
    expectedVersion: number,
    patch: { body?: string; customFields?: Fields },
  ) => call((c) => c.updateNote({ id, expectedVersion, ...patch })),
  archiveNote: (id: string, expectedVersion: number) =>
    call((c) => c.archiveNote({ id, expectedVersion })),
  restoreNote: (id: string, expectedVersion: number) =>
    call((c) => c.restoreNote({ id, expectedVersion })),
  deleteNote: (id: string) => call((c) => c.deleteNote({ id })),
  // ── annotation layer: tasks ───────────────────────────────────────────────────
  listTasks: (filter?: {
    subjectId?: string | null
    assignee?: string
    statusId?: string
    dueBefore?: string
    dueAfter?: string
    includeArchived?: boolean
    limit?: number
  }) => call((c) => c.listTasks(filter ?? {})),
  listTaskRecords: () => call((c) => c.listTaskRecords({})),
  resolveTaskSubjects: (subjectIds: ReadonlyArray<string>) =>
    call((c) => c.resolveTaskSubjects({ subjectIds })),
  /** Resolve a document's `@` mentions. Deduped server-side, so join the result
   *  on (kind, targetId) rather than by index. */
  resolveMentions: (refs: ReadonlyArray<MentionTarget>) => call((c) => c.resolveMentions({ refs })),
  /** Everything that mentions this record. Sources the caller may not read are
   *  absent, not placeholdered — see `BacklinkRef`. */
  /** Records-only typeahead for the `@` menu, across every readable concept. */
  searchMentionableRecords: (query: string, limit?: number) =>
    call((c) => c.searchMentionableRecords({ query, limit })),
  listBacklinks: (recordId: string) => call((c) => c.listBacklinks({ recordId })),
  createTask: (input: {
    subjectId: string | null
    title: string
    description?: RichTextEnvelope | null
    statusId?: string | null
    priorityId?: string | null
    labelIds?: ReadonlyArray<string>
    assignee?: string | null
    dueAt?: string | null
    customFields?: Fields
  }) => call((c) => c.createTask(input)),
  updateTask: (
    id: string,
    expectedVersion: number,
    patch: {
      title?: string
      description?: RichTextEnvelope | null
      priorityId?: string | null
      labelIds?: ReadonlyArray<string>
      dueAt?: string | null
      customFields?: Fields
    },
  ) => call((c) => c.updateTask({ id, expectedVersion, ...patch })),
  setTaskStatus: (id: string, expectedVersion: number, statusId: string) =>
    call((c) => c.setTaskStatus({ id, expectedVersion, statusId })),
  assignTask: (id: string, expectedVersion: number, assignee: string | null) =>
    call((c) => c.assignTask({ id, expectedVersion, assignee })),
  snoozeTask: (id: string, expectedVersion: number, until: string | null) =>
    call((c) => c.snoozeTask({ id, expectedVersion, until })),
  setTaskBlocked: (
    id: string,
    expectedVersion: number,
    blocked: null | { reason?: string | null; taskId?: string | null },
  ) => call((c) => c.setTaskBlocked({ id, expectedVersion, blocked })),
  archiveTask: (id: string, expectedVersion: number) =>
    call((c) => c.archiveTask({ id, expectedVersion })),
  restoreTask: (id: string, expectedVersion: number) =>
    call((c) => c.restoreTask({ id, expectedVersion })),
  deleteTask: (id: string) => call((c) => c.deleteTask({ id })),
  getActivity: (subjectId: string, limit?: number) =>
    call((c) => c.getActivity({ subjectId, limit })),
  // ── annotation layer: files ───────────────────────────────────────────────────
  // Metadata via typed RPCs; the bytes ride plain HTTP (raw body up, binary
  // down — `uploadFile` / the URL helpers below).
  listFiles: (filter?: {
    recordId?: string
    recordVersionId?: string
    bucketId?: string
    conceptId?: string
    includeArchived?: boolean
    limit?: number
  }) => call((c) => c.listFiles(filter ?? {})),
  /** Into a file property of the file's record, or out (`null` → a loose
   *  Files-panel file). Into a single-file property replaces its value. */
  moveFile: (id: string, fieldId: string | null) => call((c) => c.moveFile({ id, fieldId })),
  reorderFieldFiles: (recordId: string, fieldId: string, ids: ReadonlyArray<string>) =>
    call((c) => c.reorderFieldFiles({ recordId, fieldId, ids })),
  archiveFile: (id: string) => call((c) => c.archiveFile({ id })),
  restoreFile: (id: string) => call((c) => c.restoreFile({ id })),
  deleteFile: (id: string) => call((c) => c.deleteFile({ id })),
  /** Discard every file in a Files widget's bucket (widget/dashboard deletion). */
  purgeBucket: (bucketId: string) => call((c) => c.purgeBucket({ bucketId })),
  /** Push the widget's "Also list elsewhere" setting onto the files already in the
   *  bucket. New uploads carry the flag themselves; this catches the existing rows,
   *  so turning sharing off actually hides what's already there. */
  setBucketShared: (bucketId: string, shared: boolean) =>
    call((c) => c.setBucketShared({ bucketId, shared })),
  // ── file versions (record files) ────────────────────────────────────────────
  listFileVersions: (id: string) => call((c) => c.listFileVersions({ id })),
  restoreFileVersionAsLatest: (id: string, n: number) =>
    call((c) => c.restoreFileVersionAsLatest({ id, n })),
  archiveFileVersion: (id: string, n: number) => call((c) => c.archiveFileVersion({ id, n })),
  restoreFileVersion: (id: string, n: number) => call((c) => c.restoreFileVersion({ id, n })),
  deleteFileVersion: (id: string, n: number) => call((c) => c.deleteFileVersion({ id, n })),
  /** A new version of a record file (raw body, like an upload) with an optional
   *  note. Callers refetch — the raw JSON body isn't schema-decoded. */
  uploadFileVersion: async (id: string, file: File, note?: string): Promise<void> => {
    const trimmed = note?.trim()
    await postFile(
      fileVersionUploadUrl(id),
      file,
      trimmed ? { [UPLOAD_NOTE_HEADER]: encodeURIComponent(trimmed) } : {},
    )
  },
  /** One version's bytes; `inline` for the preview (same rules as a file). */
  fileVersionUrl: (id: string, n: number, inline = false) =>
    `/api/attachments/${id}/versions/${n}/download${inline ? "?inline=1" : ""}`,
  /** Raw-body upload onto a record or into a Files widget's own bucket.
   *  Callers refetch their list — the raw JSON body isn't schema-decoded
   *  like RPC results, so don't return it. */
  uploadFile: async (owner: FileOwner, file: File): Promise<void> => {
    await postFile(uploadUrlFor(owner), file)
  },
  /** Upload a file for a record that doesn't exist yet (the create form). Owner-
   *  less and visible to you alone until `createRecord({ files })` claims it;
   *  expires unclaimed after a day. Returns the staged attachment's id. */
  stageFile: async (file: File): Promise<{ id: string; filename: string }> => {
    const res = await postFile("/api/attachments/staged", file)
    const row = (await res.json()) as { id: string; filename: string }
    return { id: row.id, filename: row.filename }
  },
  /** Browser-native save (content-disposition: attachment). */
  fileDownloadUrl: (id: string) => `/api/attachments/${id}/download`,
  /** Inline render (img/pdf preview) — same bytes, inline disposition. */
  fileInlineUrl: (id: string) => `/api/attachments/${id}/download?inline=1`,
  // ── Version / update check ──────────────────────────────────────────────────
  /** Advisory: the server polls the registry hourly and caches in memory. */
  getVersion: async (): Promise<VersionInfo> => {
    const res = await fetch("/api/version")
    if (!res.ok) throw new Error("Failed to load version")
    return (await res.json()) as VersionInfo
  },
  // ── Org authentication config (SSO + sign-in methods) ───────────────────────
  /** Unauthenticated: what the sign-in page should render. */
  getPublicAuthMethods: async (): Promise<PublicAuthMethods> => {
    const res = await fetch("/api/auth-config/public")
    // Never block sign-in on this: a failure falls back to offering everything,
    // which is what the page did before it asked at all. No provider id, so the
    // SSO button asks for an email rather than guessing.
    if (!res.ok)
      return {
        passwordEnabled: true,
        ssoEnabled: true,
        ownerPasswordFallback: true,
        ssoProviderId: null,
      }
    return (await res.json()) as PublicAuthMethods
  },
  getAuthConfig: async (): Promise<AuthConfig> => {
    const res = await fetch("/api/auth-config/sso")
    if (!res.ok) {
      // Say WHICH failure. A bare message here hid a routing bug that 404'd this
      // endpoint (see server/router.ts `isBetterAuthPath`) behind a message that
      // read like a permissions or database problem.
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(
        `Failed to load authentication settings (${body?.error ?? `HTTP ${res.status}`})`,
      )
    }
    return (await res.json()) as AuthConfig
  },
  saveSsoProvider: async (input: SsoProviderInput): Promise<void> => {
    const res = await fetch("/api/auth-config/sso", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      // `message` carries the IdP's own discovery failure, which is the only
      // thing that tells the operator WHICH field is wrong.
      const body = (await res.json().catch(() => null)) as {
        error?: string
        message?: string
      } | null
      throw new Error(authConfigError(body?.error, body?.message))
    }
  },
  deleteSsoProvider: async (): Promise<void> => {
    const res = await fetch("/api/auth-config/sso", { method: "DELETE" })
    if (!res.ok) throw new Error("Failed to remove the SSO provider")
  },
  updateAuthMethods: async (methods: AuthMethods): Promise<void> => {
    const res = await fetch("/api/auth-config/methods", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(methods),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(authConfigError(body?.error))
    }
  },
  // ── Integration settings (per-org toggles) ──────────────────────────────────
  // ── Synced objects (connector-agnostic; RPCs) ──────────────────────────────
  listSyncBindings: (): Promise<ReadonlyArray<SyncBinding>> => call((c) => c.listSyncBindings({})),
  setSyncMode: (id: string, mode: SyncBinding["mode"]): Promise<void> =>
    call((c) => c.setSyncMode({ bindingId: id, mode })),
  setSyncEnabled: (id: string, enabled: boolean): Promise<void> =>
    call((c) => c.setSyncEnabled({ bindingId: id, enabled })),
  /** What a reset would delete (`purge`) and leave in place, unlinked (`keep`). */
  getSyncReset: (id: string): Promise<{ readonly purge: number; readonly keep: number }> =>
    call((c) => c.getSyncResetPreview({ bindingId: id })),
  resetSync: (id: string): Promise<void> => call((c) => c.resetSync({ bindingId: id })),
  syncBindingNow: (id: string): Promise<void> => call((c) => c.syncNow({ bindingId: id })),
  listSyncConflicts: (): Promise<ReadonlyArray<SyncConflict>> =>
    call((c) => c.listSyncConflicts({})),
  resolveSyncConflict: (id: string, keep: "local" | "remote"): Promise<void> =>
    call((c) => c.resolveSyncConflict({ id, keep })),
  listFailedSyncJobs: (): Promise<ReadonlyArray<FailedSyncJob>> =>
    call((c) => c.listFailedSyncJobs({})),
  getSyncMapping: (id: string): Promise<SyncMapping> =>
    call((c) => c.getSyncMapping({ bindingId: id })),
  saveSyncMapping: (id: string, input: SyncMappingInput): Promise<void> =>
    call((c) => c.saveSyncMapping({ bindingId: id, ...input })),
  retrySyncJob: (id: number): Promise<void> => call((c) => c.retrySyncJob({ id })),
  getRecordSyncState: (recordId: string): Promise<RecordSyncState> =>
    call((c) => c.getRecordSyncState({ recordId })),
  stopSyncingRecord: (recordId: string): Promise<{ readonly bindings: number }> =>
    call((c) => c.stopSyncingRecord({ recordId })),
  previewSyncMapping: (
    id: string,
    input: SyncMappingInput,
  ): Promise<ReadonlyArray<SyncPreviewRow>> =>
    call((c) => c.previewSyncMapping({ bindingId: id, ...input })),
  getSyncScope: (id: string): Promise<SyncScope> => call((c) => c.getSyncScope({ bindingId: id })),
  setSyncScopeMode: (id: string, mode: SyncScope["mode"], limit?: number): Promise<void> =>
    call((c) => c.setSyncScopeMode({ bindingId: id, mode, limit: limit ?? null })),
  browseSyncRemote: (
    id: string,
    q: { readonly search?: string; readonly page?: string | null },
  ): Promise<{ readonly items: ReadonlyArray<SyncRemoteItem>; readonly nextPage: string | null }> =>
    call((c) =>
      c.browseSyncRemote({
        bindingId: id,
        search: q.search?.trim() || null,
        page: q.page ?? null,
      }),
    ),
  setSyncPicks: (
    id: string,
    picks: ReadonlyArray<SyncPickChange>,
  ): Promise<{ readonly fetched: number; readonly released: number }> =>
    call((c) => c.setSyncPicks({ bindingId: id, picks })),
  includeNextSync: (id: string, count: number): Promise<{ readonly added: number }> =>
    call((c) => c.includeNextSync({ bindingId: id, count })),
  getIntegrationSettings: (): Promise<IntegrationSettingsState> =>
    call((c) => c.getIntegrationSettings({})),
  updateIntegrationSettings: (patch: IntegrationSettingsPatch): Promise<IntegrationSettingsState> =>
    call((c) => c.updateIntegrationSettings(patch)),
  // ── Google integration ──────────────────────────────────────────────────────
  getGoogleStatus: (): Promise<GoogleStatus> => call((c) => c.getGoogleStatus({})),
  /** The consent URL for the caller's own Google account (open it in this browser). */
  startGoogleConnect: (returnTo: string): Promise<OAuthStart> =>
    call((c) => c.startGoogleConnect({ returnTo })),
  disconnectGoogle: (): Promise<void> => call((c) => c.disconnectGoogle({})),

  listGoogleThreads: async (): Promise<ReadonlyArray<GoogleThread>> => {
    const res = await fetch("/api/integrations/google/gmail/threads")
    if (!res.ok) throw new Error("Failed to load Gmail threads")
    const body = (await res.json()) as { threads: ReadonlyArray<GoogleThread> }
    return body.threads
  },
  getGoogleThread: async (threadId: string): Promise<ReadonlyArray<GoogleMessage>> => {
    const res = await fetch(
      `/api/integrations/google/gmail/threads/${encodeURIComponent(threadId)}`,
    )
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      if (body?.error === "GMAIL_READ_SCOPE_REQUIRED") throw new Error("GMAIL_READ_SCOPE_REQUIRED")
      throw new Error("Failed to load Gmail thread")
    }
    const body = (await res.json()) as { messages: ReadonlyArray<GoogleMessage> }
    return body.messages
  },
  sendGoogleMessage: async (input: {
    to: string
    subject: string
    text: string
    threadId?: string
  }): Promise<{ id: string; threadId: string | null }> => {
    const res = await fetch("/api/integrations/google/gmail/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      if (body?.error === "GMAIL_SEND_SCOPE_REQUIRED") throw new Error("GMAIL_SEND_SCOPE_REQUIRED")
      throw new Error("Failed to send Gmail message")
    }
    return (await res.json()) as { id: string; threadId: string | null }
  },
  // ── PostHog integration ──────────────────────────────────────────────────────
  getPosthogStatus: (): Promise<PosthogStatus> => call((c) => c.getPosthogStatus({})),
  connectPosthog: (input: PosthogConnectInput): Promise<PosthogStatus> =>
    call((c) => c.connectPosthog(input)),
  disconnectPosthog: (): Promise<void> => call((c) => c.disconnectPosthog({})),
  syncPosthog: async (): Promise<void> => {
    const res = await fetch("/api/integrations/posthog/sync", { method: "POST" })
    if (!res.ok) throw await syncError(res, "PostHog")
  },
  listPosthogPersons: async (): Promise<ReadonlyArray<PosthogPerson>> => {
    const res = await fetch("/api/integrations/posthog/persons")
    if (!res.ok) throw new Error("Failed to load PostHog persons")
    const body = (await res.json()) as { persons: ReadonlyArray<PosthogPerson> }
    return body.persons
  },
  // ── Analytics (aggregated queries for the `analytics` widget) ────────────────
  runAnalyticsQuery: async (input: AnalyticsQueryInput): Promise<AnalyticsResult> => {
    const res = await fetch("/api/integrations/analytics/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string
        detail?: string | null
      } | null
      throw new AnalyticsQueryError(
        body?.error ?? "Failed to run analytics query",
        body?.detail ?? null,
      )
    }
    return (await res.json()) as AnalyticsResult
  },
  // ── Linear integration ─────────────────────────────────────────────────────────
  getLinearStatus: (): Promise<LinearStatus> => call((c) => c.getLinearStatus({})),
  connectLinear: (input: { apiKey: string; webhookSecret?: string }): Promise<LinearStatus> =>
    call((c) => c.connectLinear(input)),
  disconnectLinear: (): Promise<void> => call((c) => c.disconnectLinear({})),

  // ── Zero integration ─────────────────────────────────────────────────────────
  getZeroStatus: (): Promise<ZeroStatus> => call((c) => c.getZeroStatus({})),
  /** Throws `ZeroWorkspaceChoice` when the key sees several workspaces and none was named. */
  connectZero: async (input: { apiKey: string; workspaceId?: string }): Promise<ZeroStatus> => {
    const result = await call((c) => c.connectZero(input))
    if (result.kind === "chooseWorkspace") throw new ZeroWorkspaceChoice(result.workspaces)
    return result.status
  },
  disconnectZero: (): Promise<void> => call((c) => c.disconnectZero({})),

  // ── Slack integration ────────────────────────────────────────────────────────
  getSlackStatus: (): Promise<SlackStatus> => call((c) => c.getSlackStatus({})),
  /** The org bot install's consent URL (admin). */
  startSlackConnect: (returnTo: string): Promise<OAuthStart> =>
    call((c) => c.startSlackConnect({ returnTo })),
  /** The consent URL for the caller's own Slack user token. */
  startSlackUserConnect: (returnTo: string): Promise<OAuthStart> =>
    call((c) => c.startSlackUserConnect({ returnTo })),
  disconnectSlack: (): Promise<void> => call((c) => c.disconnectSlack({})),
  disconnectSlackUser: (): Promise<void> => call((c) => c.disconnectSlackUser({})),
  syncSlack: async (): Promise<void> => {
    const res = await fetch("/api/integrations/slack/sync", { method: "POST" })
    if (!res.ok) throw await syncError(res, "Slack")
  },
  listSlackChannels: async (): Promise<ReadonlyArray<SlackChannel>> => {
    const res = await fetch("/api/integrations/slack/channels")
    if (!res.ok) throw new Error("Failed to load Slack channels")
    const body = (await res.json()) as { channels: ReadonlyArray<SlackChannel> }
    return body.channels
  },
  postSlackMessage: async (input: {
    channel: string
    text?: string
    blocks?: unknown[]
    threadTs?: string
  }): Promise<{ ok: boolean; ts: string | null; channel: string }> => {
    const res = await fetch("/api/integrations/slack/post", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? "Failed to post Slack message")
    }
    return (await res.json()) as { ok: boolean; ts: string | null; channel: string }
  },
  /** Post a message AS the current user (xoxp token), not the bot. */
  postSlackMessageAsMe: async (input: {
    channel: string
    text?: string
    blocks?: unknown[]
    threadTs?: string
  }): Promise<{ ok: boolean; ts: string | null; channel: string }> => {
    const res = await fetch("/api/integrations/slack/post-as-me", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? "Failed to post Slack message")
    }
    return (await res.json()) as { ok: boolean; ts: string | null; channel: string }
  },
  // ── Apollo integration ─────────────────────────────────────────────────────────
  getApolloStatus: (): Promise<ApolloStatus> => call((c) => c.getApolloStatus({})),
  connectApollo: (apiKey: string): Promise<ApolloStatus> =>
    call((c) => c.connectApollo({ apiKey })),
  disconnectApollo: (): Promise<void> => call((c) => c.disconnectApollo({})),
  /** Enrich a record version's fields from Apollo via an {apolloKey → fieldId} mapping. */
  enrichApolloRecord: async (input: {
    recordVersionId: string
    mapping: Record<string, string>
    query?: Record<string, string>
    overwrite?: boolean
  }): Promise<ApolloEnrichResult> => {
    const res = await fetch("/api/integrations/apollo/enrich", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? "Failed to enrich with Apollo")
    }
    return (await res.json()) as ApolloEnrichResult
  },
  searchApollo: async (params: {
    q?: string
    titles?: string[]
    domains?: string[]
    locations?: string[]
    page?: number
    perPage?: number
  }): Promise<ApolloSearchResult> => {
    const res = await fetch("/api/integrations/apollo/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? "Failed to search Apollo")
    }
    return (await res.json()) as ApolloSearchResult
  },
  /** Bulk-import search results as new record versions onto a concept via a mapping. */
  importApollo: async (input: {
    conceptId: string
    mapping: Record<string, string>
    people: ReadonlyArray<ApolloPerson>
  }): Promise<ApolloImportResult> => {
    const res = await fetch("/api/integrations/apollo/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? "Failed to import Apollo results")
    }
    return (await res.json()) as ApolloImportResult
  },
  // ── Clay integration ────────────────────────────────────────────────────────────
  getClayStatus: (): Promise<ClayStatus> => call((c) => c.getClayStatus({})),
  connectClay: (input: {
    tableWebhookUrl: string
    apiKey?: string
    newRowConceptId?: string
    newRowMapping?: Record<string, string>
  }): Promise<ClayStatus> => call((c) => c.connectClay(input)),
  disconnectClay: (): Promise<void> => call((c) => c.disconnectClay({})),
  /**
   * Push a record version into the Clay table via a {clayColumn → fieldId} mapping.
   * Async: enriched data returns later through the Clay callback. (The Details-tile
   * "Send to Clay" button + mapping picker is a deferred follow-up.)
   */
  sendRecordToClay: async (input: {
    recordVersionId: string
    mapping: Record<string, string>
    extra?: Record<string, unknown>
  }): Promise<ClayEnrichResult> => {
    const res = await fetch("/api/integrations/clay/enrich", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? "Failed to send to Clay")
    }
    return (await res.json()) as ClayEnrichResult
  },
  // ── annotation layer: task statuses (admin) ───────────────────────────────────
  listTaskStatuses: (opts?: { includeArchived?: boolean }) =>
    call((c) => c.listTaskStatuses({ includeArchived: opts?.includeArchived })),
  createTaskStatus: (input: {
    name: string
    category: TaskStatusCategory
    color?: string | null
    isDefault?: boolean
  }) => call((c) => c.createTaskStatus(input)),
  updateTaskStatus: (input: {
    id: string
    name?: string
    color?: string | null
    category?: TaskStatusCategory
    isDefault?: boolean
  }) => call((c) => c.updateTaskStatus(input)),
  archiveTaskStatus: (id: string) => call((c) => c.archiveTaskStatus({ id })),
  restoreTaskStatus: (id: string) => call((c) => c.restoreTaskStatus({ id })),
  reorderTaskStatuses: (orders: ReadonlyArray<{ id: string; position: number }>) =>
    call((c) => c.reorderTaskStatuses({ orders })),
  // ── annotation layer: task priorities (admin) ─────────────────────────────────
  listTaskPriorities: (opts?: { includeArchived?: boolean }) =>
    call((c) => c.listTaskPriorities({ includeArchived: opts?.includeArchived })),
  createTaskPriority: (input: { name: string; color?: string | null }) =>
    call((c) => c.createTaskPriority(input)),
  updateTaskPriority: (input: { id: string; name?: string; color?: string | null }) =>
    call((c) => c.updateTaskPriority(input)),
  archiveTaskPriority: (id: string) => call((c) => c.archiveTaskPriority({ id })),
  restoreTaskPriority: (id: string) => call((c) => c.restoreTaskPriority({ id })),
  reorderTaskPriorities: (orders: ReadonlyArray<{ id: string; position: number }>) =>
    call((c) => c.reorderTaskPriorities({ orders })),
  // ── annotation layer: custom-field definitions (admin) ─────────────────────────
  listAnnotationFields: (annotationType: "note" | "task", opts?: { includeArchived?: boolean }) =>
    call((c) => c.listAnnotationFields({ annotationType, includeArchived: opts?.includeArchived })),
  addAnnotationField: (input: {
    annotationType: "note" | "task"
    name: string
    kind: FieldKind
    config?: FieldConfig
    icon?: string | null
  }) => call((c) => c.addAnnotationField(input)),
  updateAnnotationField: (input: {
    id: string
    name?: string
    config?: FieldConfig
    icon?: string | null
  }) => call((c) => c.updateAnnotationField(input)),
  archiveAnnotationField: (id: string) => call((c) => c.archiveAnnotationField({ id })),
  restoreAnnotationField: (id: string) => call((c) => c.restoreAnnotationField({ id })),
  reorderAnnotationFields: (
    annotationType: "note" | "task",
    orders: ReadonlyArray<{ id: string; position: number }>,
  ) => call((c) => c.reorderAnnotationFields({ annotationType, orders })),
  // Member deactivation; member purge is a plain-HTTP DELETE (see Members
  // directory page).
  // Record version-view layout prefs — always the caller's own row.
  getRecordViewPrefs: () => call((c) => c.getRecordViewPrefs()),
  updateRecordViewPrefs: (body: RecordViewPrefsBody) =>
    call((c) => c.updateRecordViewPrefs({ body })),
  // Org data defaults (member-readable; the write is admin-gated server-side).
  getOrgSettings: () => call((c) => c.getOrgSettings()),
  updateOrgSettings: (patch: { defaultCurrency?: string | null }) =>
    call((c) => c.updateOrgSettings(patch)),
  listDeactivatedMembers: () => call((c) => c.listDeactivatedMembers()),
  deactivateMember: (userId: string) => call((c) => c.deactivateMember({ userId })),
  reactivateMember: (userId: string) => call((c) => c.reactivateMember({ userId })),
  // ── automations (writes admin-only server-side) ────────────────────────────────
  listAutomations: (opts?: { includeArchived?: boolean }) =>
    call((c) => c.listAutomations({ includeArchived: opts?.includeArchived })),
  getAutomation: (id: string) => call((c) => c.getAutomation({ id })),
  createAutomation: (input: {
    name: string
    trigger: AutomationTrigger
    conditions?: ReadonlyArray<SidebarCondition>
    match?: "all" | "any"
    actions: ReadonlyArray<AutomationAction>
    enabled?: boolean
  }) => call((c) => c.createAutomation(input)),
  updateAutomation: (input: {
    id: string
    name?: string
    trigger?: AutomationTrigger
    conditions?: ReadonlyArray<SidebarCondition>
    match?: "all" | "any"
    actions?: ReadonlyArray<AutomationAction>
    enabled?: boolean
  }) => call((c) => c.updateAutomation(input)),
  archiveAutomation: (id: string) => call((c) => c.archiveAutomation({ id })),
  restoreAutomation: (id: string) => call((c) => c.restoreAutomation({ id })),
  deleteAutomation: (id: string) => call((c) => c.deleteAutomation({ id })),
  listAutomationRuns: (automationId: string, opts?: { limit?: number }) =>
    call((c) => c.listAutomationRuns({ automationId, limit: opts?.limit })),
  /** Dry run — reports what WOULD happen, writes nothing. */
  testAutomation: (id: string, opts?: { limit?: number }) =>
    call((c) => c.testAutomation({ id, limit: opts?.limit })),

  // ── access control ──────────────────────────────────────────────────────────
  /** Role NAMES — readable by any member (pills, the Share dialog). */
  listRoles: () => call((c) => c.listRoles()),
  rolesOf: (userId: string) => call((c) => c.rolesOf({ userId })),
  /** The rules inside a role — `configure` only. */
  listRules: (roleId: string) => call((c) => c.listRules({ roleId })),
  /** What I may do org-wide. The client can't work this out itself any more — see
   *  the note on the RPC. */
  myAccess: () => call((c) => c.myAccess()),
  roleHolders: (roleId: string) => call((c) => c.roleHolders({ roleId })),
  reassignRoleHolders: (fromRoleId: string, toRoleId: string) =>
    call((c) => c.reassignRoleHolders({ fromRoleId, toRoleId })),
  createRole: (
    name: string,
    description?: string,
    startFrom?: string,
    kind?: "user" | "automation",
  ) => call((c) => c.createRole({ name, description, startFrom, kind })),
  updateRole: (
    id: string,
    patch: {
      name?: string
      description?: string | null
      autoAssign?: boolean
      active?: boolean
      basedOn?: string | null
    },
  ) => call((c) => c.updateRole({ id, ...patch })),
  deleteRole: (id: string) => call((c) => c.deleteRole({ id })),
  assignRole: (roleId: string, userId: string) => call((c) => c.assignRole({ roleId, userId })),
  unassignRole: (roleId: string, userId: string) => call((c) => c.unassignRole({ roleId, userId })),
  /** Index 0 = highest precedence. Silently skips any id the member doesn't hold. */
  reorderMemberRoles: (userId: string, roleIds: ReadonlyArray<string>) =>
    call((c) => c.reorderMemberRoles({ userId, roleIds })),
  /** Get-or-create the member's personal role (Layer 1). */
  ensurePersonalRole: (userId: string) => call((c) => c.ensurePersonalRole({ userId })),
  addRule: (input: {
    roleId: string
    effect: "allow" | "deny"
    actions: ReadonlyArray<AccessActionName>
    resourceType: AccessResourceType
    resourceId?: string | null
    conceptId?: string | null
    condition?: AccessCondition | null
  }) => call((c) => c.addRule(input)),
  updateRule: (input: {
    ruleId: string
    effect: "allow" | "deny"
    actions: ReadonlyArray<AccessActionName>
    resourceType: AccessResourceType
    resourceId?: string | null
    conceptId?: string | null
    condition?: AccessCondition | null
  }) => call((c) => c.updateRule(input)),
  /** One pane's whole Save, atomically. `resourceId: null` is the "All" row. */
  setRoleRules: (input: {
    roleId: string
    groups: ReadonlyArray<{
      resourceType: AccessResourceType
      scopeBy?: "resource" | "concept"
      entries: ReadonlyArray<{
        resourceId: string | null
        allow: ReadonlyArray<AccessActionName>
        deny: ReadonlyArray<AccessActionName>
      }>
    }>
  }) => call((c) => c.setRoleRules(input)),
  removeRule: (ruleId: string) => call((c) => c.removeRule({ ruleId })),
  /** Omit `userId` for yourself — always allowed, no `configure` needed. */
  effectiveAccess: (userId?: string) => call((c) => c.effectiveAccess({ userId })),
  /** The targeted "why can/can't they do THIS?" trace. Same self-vs-others rule
   *  as `effectiveAccess`. */
  explainAccess: (input: {
    userId?: string
    resourceType: AccessResourceType
    resourceId?: string | null
    conceptId?: string | null
    action: AccessActionName
  }) => call((c) => c.explainAccess(input)),
}
