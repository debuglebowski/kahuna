import type { PgClient } from "@effect/sql-pg"
import {
  type AccessRole,
  type AccessRule,
  type AnnotationField,
  type Attachment,
  type AttachmentVersion,
  type AttachmentVersionChange,
  type Automation,
  type AutomationDryRun,
  type AutomationRun,
  type BacklinkRef,
  type Concept,
  type ConceptGraph,
  type Dashboard,
  type DeactivatedMember,
  type EffectiveAccess,
  type ExplainAccess,
  type Field,
  type GraphLayout,
  type GraphStyle,
  KahunaRpcs,
  type KmRecord,
  type Label,
  type MentionRef,
  type Note,
  type OrgSettings,
  type RecordDetail,
  type RecordPick,
  type RecordVersion,
  type RecordViewPrefs,
  type Relation,
  RpcError,
  type SidebarView,
  type Task,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
  type TaskSubjectRef,
} from "@kahunalabs/contract"
import { Context, Effect, Layer, type Scope } from "effect"
import { HttpEffect, type HttpServerRequest, type HttpServerResponse } from "effect/http"
import { RpcMiddleware, RpcSerialization, RpcServer } from "effect/rpc"
import {
  type AccessAction,
  type AccessResource,
  decide,
  type EngineServices,
  OrgContext,
  type OrgScope,
} from "#engine"
import { apolloStatus, connectApollo, disconnectApollo } from "./apollo"
import { auth } from "./auth"
import { clayStatus, connectClay, disconnectClay } from "./clay"
import { pool } from "./db"
import { disconnectGoogle, googleStatus, startGoogleConnect } from "./google"
import { idpManaged, idpSessionGate, refusal } from "./idpRoles"
import { integrationSettingsState, updateIntegrationSettings } from "./integrationSettings"
import * as integrations from "./integrations/api"
import {
  headVersionId,
  IntegrationRefused,
  mappingStatus,
  type SyncCaller,
} from "./integrations/api"
import { MappingInvalid } from "./integrations/mapping"
import { resyncOrg } from "./integrations/sync"
import { connectLinear, disconnectLinear, linearStatus } from "./linear"
import { canConfigure } from "./policy"
import { connectPosthog, disconnectPosthog, posthogStatus } from "./posthog"
import { instrumentRpcHandlers } from "./rpcAudit"
import { rpcProtocolRefusal, stampRpcProtocol } from "./rpcProtocol"
import { EngineBase, ERROR_MAP, resolvePolicy, sessionScope } from "./runtime"
import { clientIp, securityEvent } from "./securityLog"
import { isDeactivated, roleOf } from "./session"
import {
  disconnectSlack,
  disconnectSlackUser,
  slackStatus,
  startSlackConnect,
  startSlackUserConnect,
} from "./slack"
import * as uc from "./use-cases"
import { connectZero, disconnectZero, zeroStatus } from "./zero"

/**
 * `listRecords` cap. The engine's `findRecords` defaults to 100 — fine for a
 * paged table, but every dashboard widget (metric/breakdown/calendar/gantt)
 * aggregates or plots over the WHOLE concept, so a 100-row cap silently drops
 * data: e.g. a Calendar over a synced source with thousands of events shows
 * almost nothing (the 100 newest by creation rarely land in the viewed month).
 * Raise it to cover realistic concepts. NOTE: a true fix for unbounded concepts
 * is date-windowed loading for the date-plotting widgets — follow-up.
 */
const LIST_RECORDS_LIMIT = 50_000

/**
 * Per-request auth: derive OrgContext (org_id + actor) from the session cookie
 * in the request headers. Provided to every handler; fails the RPC otherwise.
 */
export class AuthMiddleware extends RpcMiddleware.Service<
  AuthMiddleware,
  { provides: OrgContext }
>()("kahuna/AuthMiddleware", {
  error: RpcError,
}) {}

/** Resolve the caller's scope from the request headers — or fail the RPC. */
const authenticate = (options: {
  readonly headers: Readonly<Record<string, string>>
  readonly rpc: { readonly _tag: string }
}) =>
  Effect.gen(function* () {
    const headers = new Headers(options.headers as Record<string, string>)
    const session = yield* Effect.tryPromise({
      try: () => auth.api.getSession({ headers }),
      catch: () =>
        new RpcError({ code: "INTERNAL", message: "session lookup failed", status: 500 }),
    })
    if (!session?.user) {
      return yield* Effect.fail(
        new RpcError({ code: "UNAUTHENTICATED", message: "Not signed in", status: 401 }),
      )
    }
    // ROLES FROM THE IDP: the session must carry current, ≤ interval-old role
    // evidence (idpRoles.ts). A no-op with the mode off.
    const gate = yield* Effect.promise(() => idpSessionGate(session.session.id, session.user.id))
    if (!gate.ok)
      return yield* Effect.fail(
        new RpcError({ code: gate.code, message: gate.message, status: gate.status }),
      )
    const orgId = session.session.activeOrganizationId
    if (!orgId) {
      return yield* Effect.fail(
        new RpcError({ code: "NO_ACTIVE_ORG", message: "No active org", status: 409 }),
      )
    }
    const role = yield* Effect.tryPromise({
      try: () => roleOf(session.user.id, orgId),
      catch: () => new RpcError({ code: "INTERNAL", message: "role lookup failed", status: 500 }),
    })
    if (!role) {
      securityEvent({
        event: "authz.denied",
        outcome: "denied",
        actor: session.user.id,
        orgId,
        reason: "NOT_A_MEMBER",
        ip: clientIp(headers),
        detail: { rpc: options.rpc._tag },
      })
      return yield* Effect.fail(
        new RpcError({ code: "NOT_A_MEMBER", message: "Not a member", status: 403 }),
      )
    }
    const deactivated = yield* Effect.tryPromise({
      try: () => isDeactivated(session.user.id, orgId),
      catch: () =>
        new RpcError({ code: "INTERNAL", message: "deactivation lookup failed", status: 500 }),
    })
    if (deactivated) {
      securityEvent({
        event: "authz.denied",
        outcome: "denied",
        actor: session.user.id,
        orgId,
        reason: "DEACTIVATED",
        ip: clientIp(headers),
        detail: { rpc: options.rpc._tag },
      })
      return yield* Effect.fail(
        new RpcError({ code: "DEACTIVATED", message: "Member is deactivated", status: 403 }),
      )
    }
    // The caller's access rules, resolved ONCE for the request: a list read needs
    // the whole set before it can filter, and PolicyService memoizes on the org's
    // policy generation, so this is one indexed lookup on the warm path.
    //
    // Via `resolvePolicy` (which runs on AppRuntime) rather than requiring the
    // service here: this middleware is typed `R = never`, so it cannot carry an
    // engine requirement. `resolvePolicy` never fails — it falls back to the empty
    // rule set, which grants nothing beyond resource defaults.
    const policy = yield* Effect.promise(() => resolvePolicy(orgId, session.user.id))
    // The role resolved above rides along: read visibility is enforced inside the
    // engine off `OrgContext.role` (see OrgContext.ts). `sessionScope`'s signature
    // is what guarantees a request can never claim engine ("system") privilege.
    return sessionScope(orgId, session.user.id, role, policy) satisfies OrgScope
  })

// The middleware WRAPS the handler: resolve the scope first, then run the
// handler with it provided — the order v3's `provides` middleware ran in.
const AuthMiddlewareLive = Layer.succeed(AuthMiddleware, (handler, options) =>
  Effect.flatMap(authenticate(options), (scope) =>
    Effect.provideService(handler, OrgContext, scope),
  ),
)

/** User-facing fallbacks for domain errors whose payload carries no human
 *  `message` field. Effect renders such an error's `.message` as a JSON dump of
 *  its props (e.g. `{"recordVersionId":"…"}`), which must never reach a user — these
 *  override it with prose. Errors that DO carry a `message` (e.g.
 *  FieldValidationError) keep their own, more specific text. */
const ERROR_MESSAGE: Record<string, string> = {
  // Deliberately prescribes no fix: whether a new draft is the only way out
  // depends on the concept's edit-reach setting.
  VersionFrozen: "This version is published and can't be edited.",
  VersionConflict: "This record was changed elsewhere. Reload and try again.",
  VersionPendingApproval:
    "This version is waiting for approval. Withdraw the request to change it.",
  NotTheApprover: "Only the approver named on the request can approve or reject it.",
  RecordVersionNotFound: "This record no longer exists.",
  ConceptNotFound: "This concept no longer exists.",
  FieldNotFound: "This field no longer exists.",
  RelationNotFound: "That link no longer exists.",
  LabelNotFound: "That label no longer exists.",
  RecordNotFound: "This record no longer exists.",
  RecordNotPublished: "This record has no published version yet.",
}

/** Effect's default `.message` for a fieldless TaggedError is a JSON dump of its
 *  props — not user-facing. Detect it so we fall back to prose instead. */
const isStructDump = (s: string): boolean => s.trimStart().startsWith("{")

/** Last-resort humanization of a tag: "VersionFrozen" → "Version frozen". */
const humanizeTag = (tag: string): string => {
  const spaced = tag.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  return spaced.charAt(0) + spaced.slice(1).toLowerCase()
}

/** Map any engine failure to the single serializable RpcError (mirrors HTTP codes).
 *  Mapped (domain) errors are user-facing by construction: pass their human
 *  message through (e.g. `field "title" is required`), but fall back to prose for
 *  errors whose message is just a JSON dump of their props. Anything unmapped
 *  stays an opaque INTERNAL. */
const toRpcError = (e: unknown): RpcError => {
  const tag = typeof e === "object" && e !== null ? (e as { _tag?: string })._tag : undefined
  const mapped = tag ? ERROR_MAP[tag] : undefined
  if (!mapped || !tag)
    return new RpcError({ code: "INTERNAL", message: "Internal error", status: 500 })
  const detail = (e as { message?: unknown }).message
  const message =
    typeof detail === "string" && detail.length > 0 && !isStructDump(detail)
      ? detail
      : (ERROR_MESSAGE[tag] ?? humanizeTag(tag))
  return new RpcError({ code: mapped.code, message, status: mapped.status })
}

// R-agnostic (it only rewraps the error channel), so it also passes through the
// `PgClient` a self-transacting use-case carries — see `adminSqlOn`.
const mapErr = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  eff.pipe(Effect.catch((e) => Effect.fail(toRpcError(e))))

/**
 * THE WRITE GATE. Resolves `action` against the caller's access rules. No fallback
 * of any kind any more (P8) — `false` unconditionally, for every action, not just
 * `configure`/`delete`. An admin passes because they hold the Admin role, whose
 * rules grant `*`; an owner with no other role passes only for `role`/`member`
 * (Layer 0). Silence means refused, full stop; an explicit rule is what grants
 * anything.
 *
 * Both inputs come off the scope AuthMiddleware already resolved, so this costs no
 * lookup. `"system"` is refused outright: an engine-level caller must never arrive
 * over HTTP, and `sessionScope`'s type makes that unreachable — this is the
 * belt-and-braces check that survives a future refactor.
 *
 * ── WHY THIS WAS SAFE TO CLOSE ────────────────────────────────────────────────
 *
 * The old formula (`action !== "configure" && action !== "delete"`) LOOKED like it
 * kept `view`/`create`/`edit`/`archive` open for every resource this function
 * gates — but every real call site only ever asks about `configure` (`org`,
 * `member`, `concept`, `role`), so the "open" branch was already dead: nothing here
 * ever relied on it. The actual open surface this phase closes — `bucket`/`task`/
 * `note` having no gate at all for `view`/`create` — lives in `use-cases.ts`
 * (`assertAllowed`), not here; those three never went through `requireAction` in
 * the first place.
 */
const requireAction = (
  action: AccessAction,
  resource: AccessResource = { type: "org" },
): Effect.Effect<void, RpcError, OrgContext> =>
  Effect.gen(function* () {
    const scope = yield* OrgContext
    if (scope.role === "system") {
      return yield* Effect.fail(
        new RpcError({ code: "FORBIDDEN", message: "Admin only", status: 403 }),
      )
    }
    const allowed = scope.policy
      ? decide(scope.policy, action, resource, false, { unconditionalOnly: true })
      : false
    if (!allowed) {
      return yield* Effect.fail(
        new RpcError({ code: "FORBIDDEN", message: "Admin only", status: 403 }),
      )
    }
  })

/** The gate every schema-mutating RPC used before actions existed. Kept as the name
 *  ~40 handlers already read well with; `configure` is what it always meant. */
const requireAdmin: Effect.Effect<void, RpcError, OrgContext> = requireAction("configure")

/** Run an admin-only use-case behind the gate, mapping engine errors. */
const admin = <A>(eff: Effect.Effect<unknown, unknown, OrgContext | EngineServices>) =>
  requireAdmin.pipe(Effect.andThen(as<A>(eff)))

/**
 * `admin`, but decided against ONE resource instead of the org.
 *
 * This is what makes a per-record permission grid mean anything. `admin` resolves
 * `configure` on `{type:"org"}`, so a rule naming a single concept could only ever
 * be consulted AFTER the org-wide gate had already answered — a grid cell granting
 * a member `configure` on Deals would be dead, and one denying an admin would never
 * be reached. Deciding on the resource itself makes the cell work in both
 * directions: an allow WIDENS (this role may configure Deals and nothing else), a
 * deny NARROWS (admins, but not this concept).
 *
 * The fallback is whatever `requireAction` computes — closed for `configure`/
 * `delete`, open otherwise. See the long note there.
 */
const adminOn = <A>(
  action: AccessAction,
  resource: AccessResource,
  eff: Effect.Effect<unknown, unknown, OrgContext | EngineServices>,
) => requireAction(action, resource).pipe(Effect.andThen(as<A>(eff)))

/**
 * `adminOn` for a handler that names a FIELD but must be governed by the field's
 * CONCEPT — "may configure Deals" has to cover adding and editing Deals' fields, or
 * a deny would leave the schema editable through a side door. Costs one indexed
 * lookup, on admin-rare paths only.
 */
const adminOnFieldConcept = <A>(
  action: AccessAction,
  fieldId: string,
  eff: Effect.Effect<unknown, unknown, OrgContext | EngineServices>,
) =>
  as<{ readonly conceptId: string }>(uc.getField(fieldId)).pipe(
    Effect.flatMap((f) => requireAction(action, { type: "concept", id: f.conceptId })),
    Effect.andThen(as<A>(eff)),
  )

/**
 * `adminOn` for a use-case that opens its OWN transaction, so it also needs
 * `PgClient` (only `deleteConcept`'s single-record cascade, so far). `EngineBase`
 * is built with `provideMerge` and therefore surfaces `PgClient` — the extra
 * requirement is satisfied by the same layer, it just can't be hidden behind
 * `as`'s narrower cast.
 */
const adminSqlOn = <A>(
  action: AccessAction,
  resource: AccessResource,
  eff: Effect.Effect<unknown, unknown, OrgContext | EngineServices | PgClient.PgClient>,
) =>
  requireAction(action, resource).pipe(Effect.andThen(mapErr(eff))) as Effect.Effect<
    A,
    RpcError,
    OrgContext | EngineServices | PgClient.PgClient
  >

// Casting helper for the loosely-typed (UC<unknown>) use-cases — runtime values
// already match the wire schema; this just informs the handler's return type.
/** After a membership change: synced "Assigned to" values may now resolve differently. */
const resyncMembers = () =>
  Effect.flatMap(OrgContext, ({ orgId }) => Effect.promise(() => resyncOrg(orgId)))

const as = <A>(eff: Effect.Effect<unknown, unknown, OrgContext | EngineServices>) =>
  mapErr(eff) as Effect.Effect<A, RpcError, OrgContext | EngineServices>

/**
 * ROLES FROM THE IDP (idpRoles.ts): with the mode on, who holds which people role is
 * the IdP's call, so the app refuses to change it — after the permission gate, so a
 * caller who could not have made the change anyway still reads FORBIDDEN. Automation
 * actors and automation roles are not the IdP's business and pass.
 */
const refuseIfIdpManaged = (
  what: string,
  target: { readonly userId?: string; readonly roleId?: string },
): Effect.Effect<void, RpcError, OrgContext | EngineServices> =>
  Effect.gen(function* () {
    if (!(yield* Effect.promise(idpManaged))) return
    const scope = yield* OrgContext
    if (target.roleId) {
      const roles = yield* as<ReadonlyArray<AccessRole>>(uc.listRoles())
      if (roles.find((r) => r.id === target.roleId)?.kind === "automation") return
    }
    const refused = yield* Effect.promise(() =>
      refusal({ what, actor: scope.actor, targetId: target.userId }),
    )
    if (refused)
      return yield* Effect.fail(
        new RpcError({ code: refused.code, message: refused.message, status: refused.status }),
      )
  })

/** `adminOn("configure", role)` for a change to who holds which role. */
const roleHolding = <A>(
  what: string,
  target: { readonly userId?: string; readonly roleId?: string },
  eff: Effect.Effect<unknown, unknown, OrgContext | EngineServices>,
) =>
  requireAction("configure", { type: "role" }).pipe(
    Effect.andThen(refuseIfIdpManaged(what, target)),
    Effect.andThen(as<A>(eff)),
  )

/**
 * Enforce that every `user`-kind field value is a real member of the org. The
 * engine treats a user id as an opaque logical FK (like org_id / actor) and never
 * touches the auth tables, so membership — an auth-tier concern — is validated
 * here against `bauth_member` via the shared pool (the same way auth.ts reaches
 * engine tables). Throws RpcError(422) listing any non-members.
 */
export async function assertMembers(
  orgId: string,
  conceptId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const defs = await pool.query<{ id: string }>(
    "SELECT id FROM fields WHERE org_id = $1 AND concept_id = $2 AND kind = 'user' AND archived_at IS NULL",
    [orgId, conceptId],
  )
  if (defs.rows.length === 0) return
  const ids = new Set<string>()
  for (const { id } of defs.rows) {
    const v = values[id]
    if (Array.isArray(v)) {
      for (const x of v) if (typeof x === "string") ids.add(x)
    } else if (typeof v === "string") {
      ids.add(v)
    }
  }
  if (ids.size === 0) return
  // Deactivated members are excluded: a deactivated user is blocked from the org
  // at every entry point, so assigning work to them would create a value nobody
  // can act on (and the pickers already filter them out).
  const members = await pool.query<{ user_id: string }>(
    `SELECT m.user_id FROM bauth_member m
      WHERE m.organization_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM member_deactivations d
           WHERE d.org_id = m.organization_id AND d.user_id = m.user_id
        )`,
    [orgId],
  )
  const present = new Set(members.rows.map((r) => r.user_id))
  const missing = [...ids].filter((id) => !present.has(id))
  if (missing.length > 0) {
    throw new RpcError({
      code: "VALIDATION",
      message: `not org members: ${missing.join(", ")}`,
      status: 422,
    })
  }
}

/**
 * Resolve `person` mentions to member names. Auth-tier, so it lives here rather
 * than in a use-case: the engine treats a user id as an opaque logical FK and
 * never touches `bauth_*`.
 *
 * DEACTIVATED members resolve normally, unlike in `assertMembers`. The rules
 * differ on purpose: that one governs ASSIGNING work, where a deactivated user
 * would create a value nobody can act on. This one governs displaying a name
 * someone already wrote — the person is still real and still has a profile page,
 * and blanking the mention would rewrite history to hide that they were here.
 *
 * A user id with no member row (purged, or from another org) resolves to a null
 * href, which the chip renders as an inert "former member"-style pill.
 */
async function resolvePeopleMentions(
  orgId: string,
  userIds: ReadonlyArray<string>,
): Promise<Map<string, { label: string; href: string; icon: null }>> {
  const out = new Map<string, { label: string; href: string; icon: null }>()
  if (userIds.length === 0) return out
  const rows = await pool.query<{ user_id: string; name: string | null; email: string | null }>(
    `SELECT m.user_id, u.name, u.email FROM bauth_member m
       JOIN bauth_user u ON u.id = m.user_id
      WHERE m.organization_id = $1 AND m.user_id = ANY($2::text[])`,
    [orgId, [...new Set(userIds)]],
  )
  for (const r of rows.rows) {
    // Mirrors the client's `memberLabel`: name, else email, else the raw id.
    const label = r.name?.trim() || r.email || r.user_id
    out.set(r.user_id, { label, href: `/members/${r.user_id}`, icon: null })
  }
  return out
}

/** Resolve a record version's concept, then run the member check against the patch. */
async function assertMembersForRecordVersion(
  orgId: string,
  recordVersionId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const r = await pool.query<{ concept_id: string }>(
    "SELECT concept_id FROM record_versions WHERE id = $1 AND org_id = $2 LIMIT 1",
    [recordVersionId, orgId],
  )
  const conceptId = r.rows[0]?.concept_id
  if (conceptId) await assertMembers(orgId, conceptId, patch)
}

/** A task's assignee must be a real, ACTIVE org member (the engine treats it as an
 *  opaque logical FK; membership is an auth-tier concern validated here). A
 *  deactivated member is rejected — same rule as `assertMembers`. No-op when unset. */
export async function assertAssigneeMember(
  orgId: string,
  assignee: string | null | undefined,
): Promise<void> {
  if (!assignee) return
  const members = await pool.query<{ user_id: string }>(
    `SELECT m.user_id FROM bauth_member m
      WHERE m.organization_id = $1 AND m.user_id = $2
        AND NOT EXISTS (
          SELECT 1 FROM member_deactivations d
           WHERE d.org_id = m.organization_id AND d.user_id = m.user_id
        )
      LIMIT 1`,
    [orgId, assignee],
  )
  if (members.rows.length === 0) {
    throw new RpcError({
      code: "VALIDATION",
      message: `not an active org member: ${assignee}`,
      status: 422,
    })
  }
}

/** Author/assignee/admin gate for mutating (or purging) an annotation. The engine
 *  stays permission-agnostic (org scope only), so this lives at the boundary like
 *  `requireAdmin`/`assertMembers`. A missing row is allowed through so the engine
 *  surfaces the canonical AnnotationNotFound. */
async function assertCanMutateAnnotation(orgId: string, actor: string, id: string): Promise<void> {
  const r = await pool.query<{ created_by: string | null; assignee: string | null }>(
    "SELECT created_by, assignee FROM annotations WHERE id = $1 AND org_id = $2 LIMIT 1",
    [id, orgId],
  )
  const row = r.rows[0]
  if (!row) return
  if (row.created_by === actor || row.assignee === actor) return
  const role = await roleOf(actor, orgId)
  if (await canConfigure(orgId, actor, role)) return
  throw new RpcError({
    code: "FORBIDDEN",
    message: "Only the author, assignee, or an admin may modify this",
    status: 403,
  })
}

/** Uploader/admin gate for mutating (or purging) a file that belongs to NO
 *  record — a widget-bucket or staged file. A record file passes here: the
 *  use-case gates it on writing its record (anyone who may edit the record).
 *  A missing row passes through so the engine surfaces AttachmentNotFound. */
async function assertCanMutateAttachment(orgId: string, actor: string, id: string): Promise<void> {
  const r = await pool.query<{ created_by: string | null; record_id: string | null }>(
    "SELECT created_by, record_id FROM attachments WHERE id = $1 AND org_id = $2 LIMIT 1",
    [id, orgId],
  )
  const row = r.rows[0]
  if (!row) return
  if (row.record_id) return
  if (row.created_by === actor) return
  const role = await roleOf(actor, orgId)
  if (await canConfigure(orgId, actor, role)) return
  throw new RpcError({
    code: "FORBIDDEN",
    message: "Only the uploader or an admin may modify this file",
    status: 403,
  })
}

/** Same rule as one file, applied to a whole widget bucket: you may discard it if
 *  you uploaded everything in it, otherwise it takes an admin. An empty bucket
 *  passes (the purge is then a no-op). */
async function assertCanPurgeBucket(orgId: string, actor: string, bucketId: string): Promise<void> {
  const r = await pool.query<{ created_by: string | null }>(
    "SELECT DISTINCT created_by FROM attachments WHERE bucket_id = $1 AND org_id = $2",
    [bucketId, orgId],
  )
  if (r.rows.every((row) => row.created_by === actor)) return
  const role = await roleOf(actor, orgId)
  if (await canConfigure(orgId, actor, role)) return
  throw new RpcError({
    code: "FORBIDDEN",
    message: "This widget holds files uploaded by someone else — only an admin may delete them",
    status: 403,
  })
}

/** Run an async (orgId, actor) precheck, then the use-case. Generalises `checkThen`
 *  for annotation writes that gate on author/assignee/admin. */
const guarded = <A>(
  precheck: (orgId: string, actor: string) => Promise<void>,
  run: Effect.Effect<A, unknown, OrgContext | EngineServices>,
): Effect.Effect<A, RpcError, OrgContext | EngineServices> =>
  Effect.gen(function* () {
    const { orgId, actor } = yield* OrgContext
    yield* Effect.tryPromise({
      try: () => precheck(orgId, actor),
      catch: (e) =>
        e instanceof RpcError
          ? e
          : new RpcError({ code: "INTERNAL", message: "permission check failed", status: 500 }),
    })
    return yield* mapErr(run)
  })

/** Run an auth-tier pre-check (resolved against the request's scope), then the use-case. */
const checkThen = <A, R = OrgContext | EngineServices>(
  precheck: (orgId: string, actor: string) => Promise<void>,
  run: Effect.Effect<A, unknown, R>,
): Effect.Effect<A, RpcError, R | OrgContext> =>
  Effect.gen(function* () {
    const { orgId, actor } = yield* OrgContext
    yield* Effect.tryPromise({
      try: () => precheck(orgId, actor),
      catch: (e) =>
        e instanceof RpcError
          ? e
          : new RpcError({ code: "INTERNAL", message: "membership check failed", status: 500 }),
    })
    return yield* mapErr(run)
  })

/** Deactivation guards (auth-tier): no self-deactivation, the target must be a
 *  member, and an owner can never be deactivated (mirrors the settings page's
 *  last-owner lock). Admin gating happens separately via `requireAdmin`. */
async function assertDeactivatable(orgId: string, actor: string, userId: string): Promise<void> {
  if (userId === actor) {
    throw new RpcError({
      code: "VALIDATION",
      message: "You can't deactivate yourself",
      status: 422,
    })
  }
  const role = await roleOf(userId, orgId)
  if (!role) throw new RpcError({ code: "NOT_FOUND", message: "Not a member", status: 404 })
  if (role === "owner") {
    throw new RpcError({
      code: "FORBIDDEN",
      message: "An owner can't be deactivated",
      status: 403,
    })
  }
}

const ServerRpcs = KahunaRpcs.middleware(AuthMiddleware)

/**
 * The integrations caller. `admin` is the same `configure`-on-`org` decision
 * `requireAdmin` makes — but as a value: a binding is open to an admin OR the
 * member whose connection it syncs, which only `integrations/api.ts` can tell.
 */
const integrationCaller = Effect.map(
  OrgContext,
  (scope): SyncCaller => ({
    orgId: scope.orgId,
    actor: scope.actor,
    admin:
      scope.role !== "system" &&
      scope.policy !== undefined &&
      decide(scope.policy, "configure", { type: "org" }, false, { unconditionalOnly: true }),
  }),
)

/** An integrations refusal as the RpcError it is on the wire (codes kept). */
const integrationError = (e: unknown): RpcError => {
  if (e instanceof RpcError) return e
  if (e instanceof IntegrationRefused)
    return new RpcError({ code: e.code, message: e.message, status: e.status })
  if (e instanceof MappingInvalid) {
    const detail = Array.isArray(e.detail)
      ? e.detail.join(", ")
      : typeof e.detail === "string"
        ? e.detail
        : e.code
    return new RpcError({ code: e.code, message: detail, status: mappingStatus(e.code) })
  }
  console.error("[rpc] integrations call failed", e)
  return new RpcError({ code: "INTERNAL", message: "integration call failed", status: 500 })
}

/** Run an integrations call as the caller. */
const integration = <A>(f: (caller: SyncCaller) => Promise<A>) =>
  Effect.flatMap(integrationCaller, (caller) =>
    Effect.tryPromise({ try: () => f(caller), catch: integrationError }),
  )

const notFound = () => new RpcError({ code: "NOT_FOUND", message: "Not found", status: 404 })

/** The record's head version, if the caller can read it — NOT_FOUND otherwise
 *  (an unreadable record is indistinguishable from a missing one). */
const readableHead = (recordId: string) =>
  Effect.gen(function* () {
    const head = yield* integration((c) => headVersionId(c.orgId, recordId))
    if (!head) return yield* Effect.fail(notFound())
    return yield* as<RecordVersion>(uc.getRecord(head)).pipe(Effect.mapError(notFound))
  })

const HandlersLive = ServerRpcs.toLayer(
  instrumentRpcHandlers({
    listConcepts: ({ includeArchived, withCounts }) =>
      as<ReadonlyArray<Concept>>(uc.listConcepts(includeArchived, withCounts)),
    createConcept: ({ name, color, access }) => as<Concept>(uc.createConcept(name, color, access)),
    updateConcept: ({
      id,
      name,
      pluralName,
      description,
      icon,
      color,
      versioningEnabled,
      editReach,
      approvalPolicy,
      staticLabelIds,
      defaultLabelIds,
    }) =>
      adminOn<Concept>(
        "configure",
        { type: "concept", id },
        uc.updateConcept(id, {
          name,
          pluralName,
          description,
          icon,
          color,
          versioningEnabled,
          editReach,
          approvalPolicy,
          staticLabelIds,
          defaultLabelIds,
        }),
      ),
    // Not admin-gated: any member may shape a concept's default record version layout.
    setConceptRecordView: ({ id, recordView }) =>
      as<Concept>(uc.setConceptRecordView(id, recordView)),
    setConceptTaskSource: ({ id, taskSource }) =>
      adminOn<Concept>(
        "configure",
        { type: "concept", id },
        uc.setConceptTaskSource(id, taskSource),
      ),
    setConceptTitleField: ({ id, titleFieldId }) =>
      adminOn<Concept>(
        "configure",
        { type: "concept", id },
        uc.setConceptTitleField(id, titleFieldId),
      ),
    // Admin + the member check `createRecord` does: `fields` seeds a real record,
    // so any `user`-kind value in it must be an actual org member. Without this the
    // toggle would be a hole in a rule every other write path enforces.
    setConceptSingleRecord: ({ conceptId, singleRecord, fields, files }) =>
      requireAction("configure", { type: "concept", id: conceptId }).pipe(
        Effect.andThen(
          checkThen(
            (orgId) => assertMembers(orgId, conceptId, fields ?? {}),
            uc.setConceptSingleRecord(conceptId, singleRecord, fields, files),
          ),
        ),
      ) as Effect.Effect<Concept, RpcError, OrgContext | EngineServices>,
    archiveConcept: ({ id }) =>
      adminOn<Concept>("archive", { type: "concept", id }, uc.archiveConcept(id)),
    restoreConcept: ({ id }) =>
      adminOn<Concept>("archive", { type: "concept", id }, uc.restoreConcept(id)),
    // Not `admin`: the single-record cascade needs its own transaction, hence PgClient.
    deleteConcept: ({ id }) =>
      adminSqlOn<Concept>("delete", { type: "concept", id }, uc.deleteConcept(id)),
    listLabels: ({ includeArchived }) => as<ReadonlyArray<Label>>(uc.listLabels(includeArchived)),
    createLabel: ({ name, color, primary }) => admin<Label>(uc.createLabel(name, color, primary)),
    renameLabel: ({ id, name, color, primary }) =>
      admin<Label>(uc.renameLabel(id, { name, color, primary })),
    archiveLabel: ({ id }) => admin<Label>(uc.archiveLabel(id)),
    restoreLabel: ({ id }) => admin<Label>(uc.restoreLabel(id)),
    deleteLabel: ({ id }) => admin<Label>(uc.deleteLabel(id)),
    listFields: ({ conceptId, includeArchived }) =>
      as<ReadonlyArray<Field>>(uc.listFields(conceptId, includeArchived)),
    getConceptGraph: () => as<ConceptGraph>(uc.getConceptGraph),
    getGraphLayout: () => as<GraphLayout>(uc.getGraphLayout),
    getGraphStyle: () => as<GraphStyle>(uc.getGraphStyle),
    saveGraphStyle: ({ style }) => as<GraphStyle>(uc.saveGraphStyle(style)),
    saveGraphLayout: ({ positions }) => as<GraphLayout>(uc.saveGraphLayout(positions)),
    getRecordGraphLayout: ({ recordId }) => as<GraphLayout>(uc.getRecordGraphLayout(recordId)),
    saveRecordGraphLayout: ({ recordId, positions }) =>
      as<GraphLayout>(uc.saveRecordGraphLayout(recordId, positions)),
    addField: ({ conceptId, name, kind, config, formula, icon }) =>
      adminOn<Field>(
        "configure",
        { type: "concept", id: conceptId },
        uc.addField({ conceptId, name, kind, config, formula, icon }),
      ),
    updateField: ({ id, name, config, formula, icon }) =>
      adminOnFieldConcept<Field>(
        "configure",
        id,
        uc.updateField({ id, name, config, formula, icon }),
      ),
    archiveField: ({ id }) => adminOnFieldConcept<Field>("configure", id, uc.archiveField(id)),
    restoreField: ({ id }) => adminOnFieldConcept<Field>("configure", id, uc.restoreField(id)),
    deleteField: ({ id }) => adminOnFieldConcept<Field>("configure", id, uc.deleteField(id)),
    reorderFields: ({ conceptId, orders }) =>
      adminOn<ReadonlyArray<Field>>(
        "configure",
        { type: "concept", id: conceptId },
        uc.reorderFields(conceptId, orders),
      ),
    listRecords: ({ conceptId, includeArchived }) =>
      mapErr(
        uc.listRecords(conceptId, { decorate: true, includeArchived, limit: LIST_RECORDS_LIMIT }),
      ),
    getRecord: ({ id }) => as<RecordDetail>(uc.getRecordDetail(id)),
    getSingleRecord: ({ conceptId }) => as<RecordDetail | null>(uc.getSingleRecord(conceptId)),
    getChanged: () => mapErr(uc.getChanged),
    listEvents: ({ conceptId, since, limit }) => mapErr(uc.listEvents({ conceptId, since, limit })),
    createRecord: ({ conceptId, fields, files }) =>
      checkThen(
        (orgId) => assertMembers(orgId, conceptId, fields),
        uc.createRecord(conceptId, fields, files),
      ),
    updateRecord: ({ id, expectedVersion, patch }) =>
      checkThen(
        (orgId) => assertMembersForRecordVersion(orgId, id, patch),
        uc.updateRecord(id, expectedVersion, patch),
      ),
    transitionRecord: ({ id, expectedVersion, field, to }) =>
      mapErr(uc.transitionRecord(id, expectedVersion, field, to)),
    // Archive/restore are ordinary record writes (any member); a hard delete is
    // admin-only, mirroring the schema-mutating concept/field/label deletes.
    archiveRecordVersion: ({ id, expectedVersion }) =>
      mapErr(uc.archiveRecordVersion(id, expectedVersion)),
    restoreRecordVersion: ({ id, expectedVersion }) =>
      mapErr(uc.restoreRecordVersion(id, expectedVersion)),
    deleteRecordVersion: ({ id }) => admin<RecordVersion>(uc.deleteRecordVersion(id)),
    // Versioning: lifecycle + relation editing are ordinary member writes (the
    // versioning *toggle* is admin, via updateConcept). Discarding a draft is a
    // member write (it only removes never-published work).
    listVersions: ({ recordId }) => mapErr(uc.listVersions(recordId)),
    newVersion: ({ recordId }) => mapErr(uc.newVersion(recordId)),
    // A named approver must be an ACTIVE member (membership is auth-tier, so it's
    // checked here). Whether they can read the record isn't pre-checked: approve
    // runs the read gate as them, so an approver who can't see it can't sign off.
    publishVersion: ({ id, expectedVersion, name, note, effectiveDate, approverId }) =>
      checkThen(
        (orgId) => assertAssigneeMember(orgId, approverId),
        uc.publishVersion({ id, expectedVersion, name, note, effectiveDate, approverId }),
      ),
    // Approve/reject are gated by being the NAMED approver (engine), on read access.
    approveVersion: ({ id }) => mapErr(uc.approveVersion(id)),
    rejectVersion: ({ id, reason }) => mapErr(uc.rejectVersion(id, reason)),
    withdrawApproval: ({ id }) => mapErr(uc.withdrawApproval(id)),
    setVersionInfo: ({ id, name, note, effectiveDate, attributedAuthor, attributedApprover }) =>
      mapErr(
        uc.setVersionInfo({
          id,
          name,
          note,
          effectiveDate,
          attributedAuthor,
          attributedApprover,
        }),
      ),
    importHistoricalVersion: (input) => mapErr(uc.importHistoricalVersion(input)),
    discardDraft: ({ id }) => mapErr(uc.discardDraft(id)),
    archiveRecord: ({ recordId }) => as<KmRecord>(uc.archiveRecord(recordId)),
    restoreRecord: ({ recordId }) => as<KmRecord>(uc.restoreRecord(recordId)),
    searchRecords: ({ conceptId, query, limit }) =>
      as<ReadonlyArray<RecordPick>>(uc.searchRecords(conceptId, query, limit)),
    createRelation: ({ fieldId, fromId, toRecordId, toVersionId, toId, properties }) =>
      as<Relation>(
        uc.createRelation({ fieldId, fromId, toRecordId, toVersionId, toId, properties }),
      ),
    removeRelation: ({ relationId }) => as<Relation>(uc.removeRelation(relationId)),
    // Views: any member may create/edit/reorder/toggle (no admin gate). The engine
    // service blocks touching another user's personal view via its owner scoping.
    listViews: () => as<ReadonlyArray<SidebarView>>(uc.listViews),
    createView: ({ name, icon, scope, body }) =>
      as<SidebarView>(uc.createView({ name, icon, scope, body })),
    updateView: ({ id, name, icon, hidden, scope, body }) =>
      as<SidebarView>(uc.updateView({ id, name, icon, hidden, scope, body })),
    deleteView: ({ id }) => as<SidebarView>(uc.deleteView(id)),
    reorderViews: ({ orders }) => as<ReadonlyArray<SidebarView>>(uc.reorderViews(orders)),
    // Dashboards: same model as views — any member may create/edit/reorder/toggle
    // (no admin gate); the engine service blocks touching another user's personal one.
    listDashboards: () => as<ReadonlyArray<Dashboard>>(uc.listDashboards),
    listAllDashboards: () => as<ReadonlyArray<Dashboard>>(uc.listAllDashboards),
    listRecordDashboards: ({ conceptId }) =>
      as<ReadonlyArray<Dashboard>>(uc.listRecordDashboards(conceptId)),
    createDashboard: ({ name, icon, scope, body, kind, conceptId }) =>
      as<Dashboard>(uc.createDashboard({ name, icon, scope, body, kind, conceptId })),
    updateDashboard: ({ id, name, icon, hidden, scope, body, expectedUpdatedAt }) =>
      as<Dashboard>(uc.updateDashboard({ id, name, icon, hidden, scope, body, expectedUpdatedAt })),
    deleteDashboard: ({ id }) => as<Dashboard>(uc.deleteDashboard(id)),
    reorderDashboards: ({ orders }) => as<ReadonlyArray<Dashboard>>(uc.reorderDashboards(orders)),
    // ── annotation layer: notes ───────────────────────────────────────────────────
    // Create + read are open to any member; edits/archive/purge are author/admin
    // (the note has no assignee). The per-record activity feed is a plain read.
    listNotes: ({ subjectId, includeArchived }) =>
      as<ReadonlyArray<Note>>(uc.listNotes(subjectId, includeArchived)),
    createNote: ({ subjectId, body, customFields }) =>
      as<Note>(uc.createNote({ subjectId, body, customFields })),
    updateNote: ({ id, expectedVersion, body, customFields }) =>
      guarded<Note>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.updateNote({ id, expectedVersion, body, customFields }),
      ),
    archiveNote: ({ id, expectedVersion }) =>
      guarded<Note>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.archiveNote(id, expectedVersion),
      ),
    restoreNote: ({ id, expectedVersion }) =>
      guarded<Note>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.restoreNote(id, expectedVersion),
      ),
    deleteNote: ({ id }) =>
      guarded<Note>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.deleteNote(id),
      ),
    // ── annotation layer: tasks ───────────────────────────────────────────────────
    // Create is open (assignee validated); edits/assign/status/archive/purge gate on
    // author/assignee/admin. Assignment also validates the new assignee's membership.
    listTasks: ({
      subjectId,
      conceptId,
      assignee,
      statusId,
      dueBefore,
      dueAfter,
      includeArchived,
      limit,
    }) =>
      as<ReadonlyArray<Task>>(
        uc.listTasks({
          subjectId,
          conceptId,
          assignee,
          statusId,
          dueBefore,
          dueAfter,
          includeArchived,
          limit,
        }),
      ),
    listTaskRecords: () => as<ReadonlyArray<TaskRecord>>(uc.listTaskRecords()),
    resolveTaskSubjects: ({ subjectIds }) =>
      as<ReadonlyArray<TaskSubjectRef>>(uc.resolveTaskSubjects(subjectIds)),
    // The engine resolves every kind it can gate itself; `person` is auth-tier and
    // is overlaid here (see `resolvePeopleMentions`). `page` stays null by design —
    // it is resolved client-side from the static nav table.
    searchMentionableRecords: ({ query, limit }) =>
      as<ReadonlyArray<MentionRef>>(uc.searchMentionableRecords(query, limit)),
    listBacklinks: ({ recordId }) => as<ReadonlyArray<BacklinkRef>>(uc.listBacklinks(recordId)),
    resolveMentions: ({ refs }) =>
      Effect.gen(function* () {
        const { orgId } = yield* OrgContext
        const resolved = yield* as<ReadonlyArray<MentionRef>>(uc.resolveMentions(refs))
        const personIds = refs.filter((r) => r.kind === "person").map((r) => r.targetId)
        if (personIds.length === 0) return resolved
        const people = yield* Effect.tryPromise({
          try: () => resolvePeopleMentions(orgId, personIds),
          catch: toRpcError,
        })
        return resolved.map((r) => {
          if (r.kind !== "person") return r
          const hit = people.get(r.targetId)
          return hit ? { ...r, href: hit.href, label: hit.label, icon: hit.icon } : r
        })
      }),
    createTask: ({
      subjectId,
      title,
      description,
      statusId,
      priorityId,
      labelIds,
      assignee,
      dueAt,
      customFields,
    }) =>
      checkThen(
        (orgId) => assertAssigneeMember(orgId, assignee),
        uc.createTask({
          subjectId,
          title,
          description,
          statusId,
          priorityId,
          labelIds,
          assignee,
          dueAt,
          customFields,
        }),
      ),
    updateTask: ({
      id,
      expectedVersion,
      title,
      description,
      priorityId,
      labelIds,
      dueAt,
      customFields,
    }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.updateTask({
          id,
          expectedVersion,
          title,
          description,
          priorityId,
          labelIds,
          dueAt,
          customFields,
        }),
      ),
    setTaskStatus: ({ id, expectedVersion, statusId }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.setTaskStatus(id, expectedVersion, statusId),
      ),
    assignTask: ({ id, expectedVersion, assignee }) =>
      guarded<Task>(
        async (orgId, actor) => {
          await assertCanMutateAnnotation(orgId, actor, id)
          await assertAssigneeMember(orgId, assignee)
        },
        uc.assignTask(id, expectedVersion, assignee),
      ),
    snoozeTask: ({ id, expectedVersion, until }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.snoozeTask(id, expectedVersion, until),
      ),
    setTaskBlocked: ({ id, expectedVersion, blocked }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.setTaskBlocked(id, expectedVersion, blocked),
      ),
    archiveTask: ({ id, expectedVersion }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.archiveTask(id, expectedVersion),
      ),
    restoreTask: ({ id, expectedVersion }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.restoreTask(id, expectedVersion),
      ),
    deleteTask: ({ id }) =>
      guarded<Task>(
        (orgId, actor) => assertCanMutateAnnotation(orgId, actor, id),
        uc.deleteTask(id),
      ),
    getActivity: ({ subjectId, limit }) => mapErr(uc.getActivity(subjectId, limit)),
    // ── annotation layer: files ─────────────────────────────────────────────────────
    // Reads gate on reading the host record. Record files: archive/restore/purge
    // gate on writing the record (use-case); widget/staged files on uploader or
    // admin (`assertCanMutateAttachment`). Upload is the plain-HTTP raw-body route.
    listFiles: ({ recordId, recordVersionId, bucketId, conceptId, includeArchived, limit }) =>
      as<ReadonlyArray<Attachment>>(
        uc.listFiles({ recordId, recordVersionId, bucketId, conceptId, includeArchived, limit }),
      ),
    // Any member who may write the record (gated in the use-case): a move never
    // deletes, is logged (AttachmentMoved) and reversible.
    moveFile: ({ id, fieldId }) => as<Attachment>(uc.moveFile(id, fieldId)),
    reorderFieldFiles: ({ recordId, fieldId, ids }) =>
      as<ReadonlyArray<Attachment>>(uc.reorderFieldFiles(recordId, fieldId, ids)),
    archiveFile: ({ id }) =>
      guarded<Attachment>(
        (orgId, actor) => assertCanMutateAttachment(orgId, actor, id),
        uc.archiveFile(id),
      ),
    restoreFile: ({ id }) =>
      guarded<Attachment>(
        (orgId, actor) => assertCanMutateAttachment(orgId, actor, id),
        uc.restoreFile(id),
      ),
    deleteFile: ({ id }) =>
      guarded<Attachment>(
        (orgId, actor) => assertCanMutateAttachment(orgId, actor, id),
        uc.deleteFile(id),
      ),
    // File versions: record files only, gated in the use-case (read the record to
    // list; write it to change). New versions upload over plain HTTP.
    listFileVersions: ({ id }) => as<ReadonlyArray<AttachmentVersion>>(uc.listFileVersions(id)),
    restoreFileVersionAsLatest: ({ id, n }) =>
      as<AttachmentVersionChange>(uc.restoreFileVersionAsLatest(id, n)),
    archiveFileVersion: ({ id, n }) => as<AttachmentVersionChange>(uc.archiveFileVersion(id, n)),
    restoreFileVersion: ({ id, n }) => as<AttachmentVersionChange>(uc.restoreFileVersion(id, n)),
    deleteFileVersion: ({ id, n }) => as<AttachmentVersionChange>(uc.deleteFileVersion(id, n)),
    purgeBucket: ({ bucketId }) =>
      guarded<ReadonlyArray<Attachment>>(
        (orgId, actor) => assertCanPurgeBucket(orgId, actor, bucketId),
        uc.purgeBucket(bucketId),
      ),
    // Any member, deliberately: this only mirrors the widget's own toggle onto the
    // rows, and saving that toggle into the dashboard body is already open to any
    // member. A stricter gate here would let the body and the rows disagree — the
    // very drift this call exists to prevent. Nothing is destroyed or exposed that
    // editing the widget didn't already decide.
    setBucketShared: ({ bucketId, shared }) =>
      as<ReadonlyArray<Attachment>>(uc.setBucketShared(bucketId, shared)),
    // ── annotation layer: task statuses + custom-field defs (admin) ────────────────
    listTaskStatuses: ({ includeArchived }) =>
      as<ReadonlyArray<TaskStatus>>(uc.listTaskStatuses(includeArchived)),
    createTaskStatus: ({ name, category, color, isDefault }) =>
      admin<TaskStatus>(uc.createTaskStatus({ name, category, color, isDefault })),
    updateTaskStatus: ({ id, name, color, category, isDefault }) =>
      admin<TaskStatus>(uc.updateTaskStatus({ id, name, color, category, isDefault })),
    archiveTaskStatus: ({ id }) => admin<TaskStatus>(uc.archiveTaskStatus(id)),
    restoreTaskStatus: ({ id }) => admin<TaskStatus>(uc.restoreTaskStatus(id)),
    reorderTaskStatuses: ({ orders }) =>
      admin<ReadonlyArray<TaskStatus>>(uc.reorderTaskStatuses(orders)),
    listTaskPriorities: ({ includeArchived }) =>
      as<ReadonlyArray<TaskPriority>>(uc.listTaskPriorities(includeArchived)),
    createTaskPriority: ({ name, color }) =>
      admin<TaskPriority>(uc.createTaskPriority({ name, color })),
    updateTaskPriority: ({ id, name, color }) =>
      admin<TaskPriority>(uc.updateTaskPriority({ id, name, color })),
    archiveTaskPriority: ({ id }) => admin<TaskPriority>(uc.archiveTaskPriority(id)),
    restoreTaskPriority: ({ id }) => admin<TaskPriority>(uc.restoreTaskPriority(id)),
    reorderTaskPriorities: ({ orders }) =>
      admin<ReadonlyArray<TaskPriority>>(uc.reorderTaskPriorities(orders)),
    listAnnotationFields: ({ annotationType, includeArchived }) =>
      as<ReadonlyArray<AnnotationField>>(uc.listAnnotationFields(annotationType, includeArchived)),
    addAnnotationField: ({ annotationType, name, kind, config, icon }) =>
      admin<AnnotationField>(uc.addAnnotationField({ annotationType, name, kind, config, icon })),
    updateAnnotationField: ({ id, name, config, icon }) =>
      admin<AnnotationField>(uc.updateAnnotationField({ id, name, config, icon })),
    archiveAnnotationField: ({ id }) => admin<AnnotationField>(uc.archiveAnnotationField(id)),
    restoreAnnotationField: ({ id }) => admin<AnnotationField>(uc.restoreAnnotationField(id)),
    reorderAnnotationFields: ({ annotationType, orders }) =>
      admin<ReadonlyArray<AnnotationField>>(uc.reorderAnnotationFields(annotationType, orders)),
    // Record version-view layout prefs: both target the caller's own row.
    getRecordViewPrefs: () => as<RecordViewPrefs>(uc.getRecordViewPrefs),
    updateRecordViewPrefs: ({ body }) => as<RecordViewPrefs>(uc.updateRecordViewPrefs(body)),
    // Deactivation: the list is member-readable (drives picker filtering + the
    // directory toggle); the writes are admin-only with auth-tier guards. A purge
    // is the plain-HTTP DELETE /api/org/members/:userId (see router.ts).
    // Org data defaults: member-readable, admin-written.
    getOrgSettings: () => as<OrgSettings>(uc.getOrgSettings),
    updateOrgSettings: ({ defaultCurrency }) =>
      admin<OrgSettings>(uc.updateOrgSettings({ defaultCurrency })),
    listDeactivatedMembers: () => as<ReadonlyArray<DeactivatedMember>>(uc.listDeactivatedMembers),
    deactivateMember: ({ userId }) =>
      (
        requireAction("configure", { type: "member" }).pipe(
          Effect.andThen(
            checkThen(
              (orgId, actor) => assertDeactivatable(orgId, actor, userId),
              uc.deactivateMember(userId),
            ),
          ),
        ) as Effect.Effect<DeactivatedMember, RpcError, OrgContext | EngineServices>
      ).pipe(Effect.tap(resyncMembers)),
    reactivateMember: ({ userId }) =>
      adminOn<{ userId: string }>(
        "configure",
        { type: "member" },
        uc.reactivateMember(userId),
      ).pipe(Effect.tap(resyncMembers)),
    // Automations. Reads are member-visible (a record's activity trail names the
    // automation that touched it, so the list must be resolvable); every WRITE is
    // admin-gated, because an automation writes to everyone's records.
    listAutomations: ({ includeArchived }) =>
      as<ReadonlyArray<Automation>>(uc.listAutomations(includeArchived)),
    getAutomation: ({ id }) => as<Automation>(uc.getAutomation(id)),
    createAutomation: ({ name, trigger, conditions, match, actions, enabled }) =>
      admin<Automation>(
        uc.createAutomation({ name, trigger, conditions, match, actions, enabled }),
      ),
    updateAutomation: ({ id, name, trigger, conditions, match, actions, enabled }) =>
      admin<Automation>(
        uc.updateAutomation({ id, name, trigger, conditions, match, actions, enabled }),
      ),
    archiveAutomation: ({ id }) => admin<Automation>(uc.archiveAutomation(id)),
    restoreAutomation: ({ id }) => admin<Automation>(uc.restoreAutomation(id)),
    deleteAutomation: ({ id }) => admin<{ id: string }>(uc.deleteAutomation(id)),
    listAutomationRuns: ({ automationId, limit }) =>
      as<ReadonlyArray<AutomationRun>>(uc.listAutomationRuns(automationId, limit)),
    // A dry run writes nothing, but it reads every record of a concept — keep it
    // behind the same gate as the editor that launches it.
    testAutomation: ({ id, limit }) => admin<AutomationDryRun>(uc.testAutomation(id, limit)),

    // ── roles ──────────────────────────────────────────────────────────────────
    // Role NAMES are org vocabulary — any member may read them (they render as pills
    // on /members). The RULES inside a role are the sensitive half and need
    // `configure` on `role` — its OWN resource type, not blanket org-configure, so
    // "may manage permissions" is grantable without also handing out schema/settings
    // administration. See the artifact's Surfaces table.
    listRoles: () => as<ReadonlyArray<AccessRole>>(uc.listRoles()),
    rolesOf: ({ userId }) => as<ReadonlyArray<AccessRole>>(uc.rolesOfUser(userId)),
    listRules: ({ roleId }) =>
      adminOn<ReadonlyArray<AccessRule>>("configure", { type: "role" }, uc.listRules(roleId)),
    // Not `admin`-gated, deliberately: this is how a client finds out whether it is an
    // admin, so gating it on being one makes it useless. It reveals only the caller's
    // own answer.
    //
    // `canConfigure` no longer short-circuits on `role === "owner"` — that was the
    // pre-Layer-0 bypass, and it drove the Settings nav's admin affordances, so
    // leaving it in would have shown an owner with no admin role a UI whose actual
    // writes all 403. `scope.policy` already carries the Layer 0 floor for an owner
    // (`sessionScope`), which does not cover `org` — same decision `requireAction`
    // makes underneath every one of those routes.
    myAccess: () =>
      Effect.gen(function* () {
        const scope = yield* OrgContext
        const has = (type: "org" | "role") =>
          scope.policy !== undefined &&
          decide(scope.policy, "configure", { type }, false, { unconditionalOnly: true })
        return {
          isOwner: scope.role === "owner",
          canConfigure: has("org"),
          canConfigureRoles: has("role"),
          rolesManagedByIdp: yield* Effect.promise(idpManaged),
        }
      }),
    roleHolders: ({ roleId }) =>
      adminOn<{ readonly actors: ReadonlyArray<string> }>(
        "configure",
        { type: "role" },
        uc.roleHolders(roleId),
      ),
    reassignRoleHolders: ({ fromRoleId, toRoleId }) =>
      roleHolding<{ readonly moved: number }>(
        "reassignRoleHolders",
        { roleId: fromRoleId },
        uc.reassignRoleHolders({ fromRoleId, toRoleId }),
      ),
    createRole: ({ name, description, kind, startFrom }) =>
      adminOn<AccessRole>(
        "configure",
        { type: "role" },
        uc.createRole({ name, description, kind, startFrom }),
      ),
    updateRole: ({ id, name, description, autoAssign, active, basedOn }) =>
      adminOn<AccessRole>(
        "configure",
        { type: "role" },
        uc.updateRole({ id, name, description, autoAssign, active, basedOn }),
      ),
    deleteRole: ({ id }) =>
      adminOn<{ readonly id: string }>("configure", { type: "role" }, uc.deleteRole(id)),
    assignRole: ({ roleId, userId }) =>
      roleHolding<{ readonly ok: boolean }>(
        "assignRole",
        { userId },
        uc.assignRole(roleId, userId),
      ),
    unassignRole: ({ roleId, userId }) =>
      roleHolding<{ readonly ok: boolean }>(
        "unassignRole",
        { userId },
        uc.unassignRole(roleId, userId),
      ),
    reorderMemberRoles: ({ userId, roleIds }) =>
      roleHolding<{ readonly ok: boolean }>(
        "reorderMemberRoles",
        { userId },
        uc.reorderMemberRoles(userId, roleIds),
      ),
    ensurePersonalRole: ({ userId }) =>
      adminOn<AccessRole>("configure", { type: "role" }, uc.ensurePersonalRole(userId)),
    addRule: ({ roleId, effect, actions, resourceType, resourceId, conceptId, condition }) =>
      adminOn<{ readonly id: string }>(
        "configure",
        { type: "role" },
        uc.addRule({ roleId, effect, actions, resourceType, resourceId, conceptId, condition }),
      ),
    updateRule: ({ ruleId, effect, actions, resourceType, resourceId, conceptId, condition }) =>
      adminOn<{ readonly id: string }>(
        "configure",
        { type: "role" },
        uc.updateRule({ ruleId, effect, actions, resourceType, resourceId, conceptId, condition }),
      ),
    setRoleRules: ({ roleId, groups }) =>
      adminOn<{ readonly ok: boolean }>(
        "configure",
        { type: "role" },
        uc.setRoleRules({ roleId, groups }),
      ),
    removeRule: ({ ruleId }) =>
      adminOn<{ readonly id: string }>("configure", { type: "role" }, uc.removeRule(ruleId)),
    /**
     * Asking about YOURSELF is always allowed — that is the point of the self-serve
     * report ("why can't I see this?" answered without an admin). Asking about
     * someone else needs `configure` on `role` — this section lives on the member
     * ACCESS page (P5), which the same permission gates end to end: seeing why a
     * decision came out the way it did is "may manage permissions", same as
     * assigning the role that made it.
     *
     * The target's membership role decides whether their trace carries the Layer 0
     * floor — a fact `PolicyService.resolve` doesn't know (it only reads
     * `access_rules`), the same reason `assertDeactivatable` looks it up here rather
     * than trusting the resolved policy alone.
     */
    effectiveAccess: ({ userId }) =>
      Effect.gen(function* () {
        const scope = yield* OrgContext
        const target = userId ?? scope.actor
        if (target !== scope.actor) yield* requireAction("configure", { type: "role" })
        const targetRole = yield* Effect.tryPromise({
          try: () => roleOf(target, scope.orgId),
          catch: () =>
            new RpcError({ code: "INTERNAL", message: "role lookup failed", status: 500 }),
        })
        return yield* as<EffectiveAccess>(uc.effectiveAccess(target, targetRole === "owner"))
      }),
    /** The targeted twin of `effectiveAccess` — same self-vs-others gate, same
     *  Layer-0 lookup, one specific (resource, action) traced instead of every rule
     *  listed. */
    explainAccess: ({ userId, resourceType, resourceId, conceptId, action }) =>
      Effect.gen(function* () {
        const scope = yield* OrgContext
        const target = userId ?? scope.actor
        if (target !== scope.actor) yield* requireAction("configure", { type: "role" })
        const targetRole = yield* Effect.tryPromise({
          try: () => roleOf(target, scope.orgId),
          catch: () =>
            new RpcError({ code: "INTERNAL", message: "role lookup failed", status: 500 }),
        })
        return yield* as<ExplainAccess>(
          uc.explainAccess(
            target,
            targetRole === "owner",
            resourceType,
            resourceId ?? null,
            conceptId ?? null,
            action,
          ),
        )
      }),
    // ── integrations: synced objects ─────────────────────────────────────────────
    // A binding is open to an admin or the member whose connection it syncs;
    // integrations/api.ts decides which (it needs the connection's owner).
    listSyncBindings: () => integration((c) => integrations.listBindings(c)),
    setSyncEnabled: ({ bindingId, enabled }) =>
      integration((c) => integrations.setEnabled(c, bindingId, enabled)),
    setSyncMode: ({ bindingId, mode }) =>
      integration((c) => integrations.setMode(c, bindingId, mode)),
    syncNow: ({ bindingId }) => integration((c) => integrations.syncNow(c, bindingId)),
    getSyncResetPreview: ({ bindingId }) =>
      integration((c) => integrations.previewReset(c, bindingId)),
    resetSync: ({ bindingId }) =>
      integration(async (c) => {
        await integrations.reset(c, bindingId)
      }),
    getSyncMapping: ({ bindingId }) => integration((c) => integrations.getMapping(c, bindingId)),
    saveSyncMapping: ({ bindingId, conceptId, fieldMap, matchKey }) =>
      integration((c) => integrations.putMapping(c, bindingId, { conceptId, fieldMap, matchKey })),
    previewSyncMapping: ({ bindingId, conceptId, fieldMap, matchKey }) =>
      integration((c) => integrations.preview(c, bindingId, { conceptId, fieldMap, matchKey })),
    getSyncScope: ({ bindingId }) => integration((c) => integrations.getScope(c, bindingId)),
    setSyncScopeMode: ({ bindingId, mode, limit }) =>
      integration((c) => integrations.putScopeMode(c, bindingId, mode, limit ?? null)),
    browseSyncRemote: ({ bindingId, search, page }) =>
      integration((c) =>
        integrations.browse(c, bindingId, { search: search ?? null, page: page ?? null }),
      ),
    setSyncPicks: ({ bindingId, picks }) =>
      integration((c) =>
        integrations.pick(
          c,
          bindingId,
          picks.map((p) => ({ externalId: p.externalId, label: p.label ?? null, state: p.state })),
        ),
      ),
    includeNextSync: ({ bindingId, count }) =>
      integration((c) => integrations.pickNext(c, bindingId, count)),
    stopSyncingRecord: ({ recordId }) => integration((c) => integrations.stopRecord(c, recordId)),
    // Whoever can read the record may see its sync state.
    getRecordSyncState: ({ recordId }) =>
      readableHead(recordId).pipe(
        Effect.andThen(integration((c) => integrations.recordState(c.orgId, recordId))),
      ),
    listSyncConflicts: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => integrations.conflicts(c.orgId)))),
    // Any reader of the record: "remote" only settles; "local" re-applies the
    // local value through the ordinary write, so the member's own write access
    // applies and the two-way guard queues the push like any other edit.
    resolveSyncConflict: ({ id, keep }) =>
      Effect.gen(function* () {
        const conflict = yield* integration((c) => integrations.conflictById(c.orgId, id))
        if (!conflict) return yield* Effect.fail(notFound())
        const head = yield* readableHead(conflict.recordId)
        if (keep === "local") {
          if (conflict.kind !== "field" || !conflict.fieldId)
            return yield* Effect.fail(
              new RpcError({
                code: "CANNOT_KEEP_LOCAL",
                message: "Only a field conflict can keep the local value",
                status: 400,
              }),
            )
          const patch = { [conflict.fieldId]: conflict.localValue }
          yield* checkThen(
            (orgId) => assertMembersForRecordVersion(orgId, head.id, patch),
            uc.updateRecord(head.id, Number(head.version), patch),
          )
        }
        yield* integration((c) => integrations.settleConflict(c, id, keep))
      }),
    listFailedSyncJobs: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => integrations.failedJobs(c.orgId)))),
    retrySyncJob: ({ id }) =>
      requireAdmin.pipe(Effect.andThen(integration((c) => integrations.retryJob(c.orgId, id)))),
    // ── integrations: Zero ───────────────────────────────────────────────────────
    getZeroStatus: () => integration((c) => zeroStatus(c.orgId)),
    connectZero: ({ apiKey, workspaceId }) =>
      requireAdmin.pipe(
        Effect.andThen(integration((c) => connectZero(c.orgId, c.actor, { apiKey, workspaceId }))),
      ),
    disconnectZero: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => disconnectZero(c.orgId)))),
    // ── integrations: key-based connectors (admin connects, members read) ──────
    getLinearStatus: () => integration((c) => linearStatus(c.orgId)),
    connectLinear: (input) =>
      requireAdmin.pipe(Effect.andThen(integration((c) => connectLinear(c.orgId, c.actor, input)))),
    disconnectLinear: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => disconnectLinear(c.orgId, c.actor)))),
    getPosthogStatus: () => integration((c) => posthogStatus(c.orgId, c.admin)),
    connectPosthog: (input) =>
      requireAdmin.pipe(
        Effect.andThen(integration((c) => connectPosthog(c.orgId, c.actor, input))),
      ),
    disconnectPosthog: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => disconnectPosthog(c.orgId, c.actor)))),
    getApolloStatus: () => integration((c) => apolloStatus(c.orgId)),
    connectApollo: (input) =>
      requireAdmin.pipe(Effect.andThen(integration((c) => connectApollo(c.orgId, c.actor, input)))),
    disconnectApollo: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => disconnectApollo(c.orgId, c.actor)))),
    getClayStatus: () => integration((c) => clayStatus(c.orgId, c.admin)),
    connectClay: (input) =>
      requireAdmin.pipe(Effect.andThen(integration((c) => connectClay(c.orgId, c.actor, input)))),
    disconnectClay: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => disconnectClay(c.orgId, c.actor)))),
    // ── integrations: OAuth connectors ───────────────────────────────────────────
    // A start returns the consent URL; the callback (REST) then checks the
    // browser session is the same user that started it.
    getGoogleStatus: () => integration((c) => googleStatus(c.orgId, c.actor)),
    startGoogleConnect: (input) => integration((c) => startGoogleConnect(c.orgId, c.actor, input)),
    disconnectGoogle: () => integration((c) => disconnectGoogle(c.orgId, c.actor)),
    getSlackStatus: () => integration((c) => slackStatus(c.orgId, c.actor)),
    startSlackConnect: (input) =>
      requireAdmin.pipe(
        Effect.andThen(integration((c) => startSlackConnect(c.orgId, c.actor, input))),
      ),
    startSlackUserConnect: (input) =>
      integration((c) => startSlackUserConnect(c.orgId, c.actor, input)),
    disconnectSlack: () =>
      requireAdmin.pipe(Effect.andThen(integration((c) => disconnectSlack(c.orgId, c.actor)))),
    disconnectSlackUser: () => integration((c) => disconnectSlackUser(c.orgId, c.actor)),
    // ── integrations: per-org settings ───────────────────────────────────────────
    getIntegrationSettings: () => integration((c) => integrationSettingsState(c.orgId, c.admin)),
    updateIntegrationSettings: (patch) =>
      requireAdmin.pipe(
        Effect.andThen(
          integration(async (c) => {
            await updateIntegrationSettings(c.orgId, c.actor, patch)
            return integrationSettingsState(c.orgId, true)
          }),
        ),
      ),
  }),
).pipe(Layer.provide(EngineBase))

const ServerLayer = Layer.mergeAll(HandlersLive, AuthMiddlewareLive, RpcSerialization.layerNdjson)

/** The RPC server's HTTP app. The server fiber it starts lives in this layer's scope. */
class RpcHttpApp extends Context.Service<
  RpcHttpApp,
  Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    Scope.Scope | HttpServerRequest.HttpServerRequest
  >
>()("kahuna/RpcHttpApp") {}

const RpcHttpAppLive = Layer.effect(RpcHttpApp, RpcServer.toHttpEffect(ServerRpcs)).pipe(
  Layer.provide(ServerLayer),
)

/** The RPC endpoint as `(Request) => Promise<Response>`, before the protocol gate. */
const { handler: rpcWebHandler } = HttpEffect.toWebHandlerLayerWith(RpcHttpAppLive, {
  toHandler: (context) => Effect.succeed(Context.get(context, RpcHttpApp)),
})

/**
 * A `(Request) => Promise<Response>` for the RPC endpoint, mounted in Bun.serve.
 * A request from another protocol generation is refused before it is decoded;
 * every response carries this server's generation (see rpcProtocol.ts).
 */
export const rpcHandler = async (request: Request): Promise<Response> =>
  rpcProtocolRefusal(request) ?? stampRpcProtocol(await rpcWebHandler(request))
