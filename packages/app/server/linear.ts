import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import type { LinearStatus } from "@kahunalabs/contract"
import { and, eq } from "drizzle-orm"
import { linearAuditLog, linearConnection } from "#db"
import { db, pool } from "./db"
import { type AuditEntry, writeAuditLog } from "./integrations/audit"
import type { Connector, ExternalRecord } from "./integrations/connector"
import { decryptToken, encryptToken, webhookTokenFrom } from "./integrations/crypto"
import { connectorFailure } from "./integrations/errors"
import { sleepBeforeRetry } from "./integrations/http"
import { memberFor, membersByEmail } from "./integrations/members"
import type { ProvisionConceptSpec } from "./integrations/records"
import { IntegrationRefused } from "./integrations/refused"
import { connectionForOrgIn } from "./integrations/rows"
import {
  applyRemote,
  bindingsForConnection,
  ensureBinding,
  inScope,
  isLive,
  receiveWebhook,
  registerConnector,
  SyncFatal,
  syncConnection,
} from "./integrations/sync"
import { webhookRejected } from "./securityLog"
import { resolveAdmin, resolveOrg } from "./session"

/**
 * Linear connector — a key-based integration built on the PostHog template.
 * Auth is a Linear personal API key stored ENCRYPTED at the org level (one
 * connection per org). Unlike PostHog/Google's REST APIs, Linear is a single
 * GraphQL endpoint (`https://api.linear.app/graphql`): every call is a POST of
 * a query string + variables. `linearGraphQL` mirrors `posthogRequest` — 429/5xx
 * retry+backoff plus GraphQL-level error surfacing.
 *
 * Built on the generic connector interface (`integrations/connector.ts`): one
 * sync object, `issue`, mirrored into the managed "Linear - Ticket" concept and
 * keyed by Linear's issue uuid (the human `identifier` changes when an issue
 * moves team). Pulls, the reconcile schedule, deletions, webhook → re-fetch and
 * dedupe are all the generic machinery's; this file only talks to Linear. Plus
 * connect/status/disconnect and the write-back mutations automations use.
 */

const LINEAR_API_URL = "https://api.linear.app/graphql"

const json = (body: unknown, status = 200) => Response.json(body, { status })

type LinearFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>
let linearFetch: LinearFetch = fetch

export const setLinearFetchForTest = (next: LinearFetch) => {
  linearFetch = next
}

type GraphQLResponse<T> = { data?: T; errors?: Array<{ message?: string }> }

/**
 * Authenticated Linear GraphQL call. Linear personal API keys go in the raw
 * `Authorization` header (no `Bearer` prefix — that's OAuth only). Retries
 * 429/5xx up to 3× with backoff honoring `Retry-After`, just like
 * `posthogRequest`. A 200 carrying a GraphQL `errors` array is still an error.
 */
export async function linearGraphQL<T>(
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
  attempt = 0,
): Promise<T> {
  const res = await linearFetch(LINEAR_API_URL, {
    method: "POST",
    headers: {
      authorization: token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  })
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    await sleepBeforeRetry(res, attempt)
    return linearGraphQL<T>(token, query, variables, attempt + 1)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    const err = new Error(`Linear API ${res.status}: ${detail}`)
    ;(err as Error & { status?: number }).status = res.status
    throw err
  }
  const payload = (await res.json()) as GraphQLResponse<T>
  if (payload.errors?.length) {
    throw new Error(`Linear GraphQL error: ${payload.errors.map((e) => e.message).join("; ")}`)
  }
  return payload.data as T
}

/** Write one row to this connector's audit log. */
const audit = (input: AuditEntry) => writeAuditLog(linearAuditLog, input)

const connectionForOrg = (orgId: string) => connectionForOrgIn(linearConnection, orgId)

/**
 * The org's Linear connection, only when usable (connected + has a key).
 *
 * Exists for callers outside a request — the automation runner has an org id but
 * no `Request` to authenticate. Mirrors `posthogConnectionForOrg`, INCLUDING the
 * status filter: `connectionForOrgIn` has no status predicate, so without this a
 * disconnected row would reach `tokenFor` and throw instead of reading as "not
 * connected". Returning null (never throwing) is what lets an action record a
 * missing integration as an outcome rather than failing the whole run.
 */
export const linearConnectionForOrg = async (orgId: string) => {
  const row = await connectionForOrg(orgId)
  return row?.status === "connected" ? row : null
}

const tokenFor = (conn: LinearConn): string => {
  const token = decryptToken(conn.token)
  if (!token) throw new Error("Linear connection has no API key")
  return token
}

// ── GraphQL documents ─────────────────────────────────────────────────────────

const VIEWER_QUERY = "query { viewer { id name } }"

// `filter` is `{}` for a full snapshot, `{ updatedAt: { gte } }` for an
// incremental pull. Archived issues are excluded by default, which is exactly
// what a full snapshot's deletion sweep wants.
const ISSUES_QUERY = `query Issues($after: String, $filter: IssueFilter) {
  issues(first: 100, after: $after, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title url priority updatedAt dueDate
      state { name type }
      assignee { id name email }
      team { id key }
    }
  }
}`

// Newest first, for picking issues (Records scope).
const BROWSE_QUERY = `query Browse($first: Int!, $after: String, $filter: IssueFilter) {
  issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title url priority updatedAt dueDate
      state { name type }
      assignee { id name email }
      team { id key }
    }
  }
}`

// One issue, for a webhook-triggered re-fetch. `archivedAt`/`trashed` read as
// "gone" — the same thing a full snapshot concludes from its absence.
const ISSUE_QUERY = `query Issue($id: String!) {
  issue(id: $id) {
    id identifier title url priority updatedAt dueDate archivedAt trashed
    state { name type }
    assignee { id name email }
    team { id key }
  }
}`

const ISSUE_UPDATE_MUTATION = `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue {
      id identifier title url priority updatedAt dueDate
      state { name type }
      assignee { id name email }
      team { id key }
    }
  }
}`

// Resolves the issue's team and the completed-type workflow state to "close"
// into, generically (no hardcoded state names).
const ISSUE_CLOSE_QUERY = `query IssueClose($id: String!) {
  issue(id: $id) {
    id
    team {
      id
      states(filter: { type: { eq: "completed" } }, first: 1) {
        nodes { id name type }
      }
    }
  }
}`

// The node selection every write-back must return, so its result can feed
// straight into `mirrorIssue` without a second round trip.
const ISSUE_NODE_FIELDS = `id identifier title url priority updatedAt dueDate
  state { name type }
  assignee { id name email }
  team { id key }`

const ISSUE_CREATE_MUTATION = `mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { ${ISSUE_NODE_FIELDS} }
  }
}`

// Comments have no mirror table and no place in TICKET_CONCEPT, so the created
// comment is deliberately not re-mirrored — only its id comes back.
const COMMENT_CREATE_MUTATION = `mutation CommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) {
    success
    comment { id url }
  }
}`

/**
 * Resolve a Linear user id from an email.
 *
 * Assigning by email is what lets `linear.assign` work with no KM-member →
 * Linear-user mapping table: both sides already know the address
 * (`bauth_user.email` is notNull + unique). `includeDisabled` is left at its
 * default false ON PURPOSE — assigning to a deactivated account should miss and
 * be recorded, not silently succeed.
 */
const USER_BY_EMAIL_QUERY = `query UserByEmail($email: String!) {
  users(filter: { email: { eq: $email } }, first: 1) {
    nodes { id name email }
  }
}`

// Fallback for the above: if `UserFilter.email`'s comparator shape ever differs
// from what we assume, one unfiltered page + an in-memory match still resolves.
const USERS_PAGE_QUERY = `query Users($after: String) {
  users(first: 250, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id name email }
  }
}`

const TEAMS_QUERY = `query Teams {
  teams(first: 250) { nodes { id key name } }
}`

type LinearIssueNode = {
  id: string
  identifier?: string | null
  title?: string | null
  url?: string | null
  priority?: number | null
  updatedAt?: string | null
  state?: { name?: string | null; type?: string | null } | null
  assignee?: { id?: string | null; name?: string | null; email?: string | null } | null
  team?: { id?: string | null; key?: string | null } | null
  /** Timeless date, "YYYY-MM-DD". */
  dueDate?: string | null
}

// ── connect / disconnect / status ───────────────────────────────────────────

/** Connect the org's Linear with an API key. The caller is an admin (the RPC gate):
 *  one org-wide key + webhook secret drives the issue sync for every member. */
export async function connectLinear(
  orgId: string,
  actor: string,
  input: { readonly apiKey: string; readonly webhookSecret?: string | null },
): Promise<LinearStatus> {
  const token = input.apiKey.trim()
  if (!token) throw new IntegrationRefused("API_KEY_REQUIRED", 400)

  let viewer: { id?: string; name?: string }
  try {
    const data = await linearGraphQL<{ viewer?: { id?: string; name?: string } }>(
      token,
      VIEWER_QUERY,
    )
    if (!data?.viewer?.id) throw new Error("viewer query returned no user")
    viewer = data.viewer
  } catch (error) {
    // Bad key / unreachable host → an auth failure, not a 500. The upstream body
    // goes to the log, not the client (see integrations/errors.ts).
    throw new IntegrationRefused(
      "INVALID_API_KEY",
      400,
      connectorFailure("linear", "connect", error),
    )
  }

  const existing = await connectionForOrg(orgId)
  const webhookSecret = input.webhookSecret?.trim()
  const values = {
    orgId,
    userId: actor,
    token: encryptToken(token),
    webhookToken: existing?.webhookToken ?? randomUUID(),
    webhookSecret: webhookSecret ? encryptToken(webhookSecret) : (existing?.webhookSecret ?? null),
    viewerId: viewer.id ?? null,
    viewerName: viewer.name ?? null,
    status: "connected",
    disconnectedAt: null,
    lastError: null,
  }
  const [connection] = existing
    ? await db
        .update(linearConnection)
        .set(values)
        .where(eq(linearConnection.id, existing.id))
        .returning()
    : await db.insert(linearConnection).values(values).returning()
  if (!connection) throw new IntegrationRefused("CONNECTION_WRITE_FAILED", 500)
  await audit({
    orgId,
    userId: actor,
    connectionId: connection.id,
    action: "connect",
    detail: { viewerId: viewer.id },
  })
  // Creates the Issue binding — off, so nothing imports until someone enables it.
  await syncConnection(linearConnector, connection).catch((error) =>
    audit({
      orgId,
      userId: actor,
      connectionId: connection.id,
      action: "sync.initial",
      status: "error",
      detail: { error: String(error) },
    }),
  )
  return linearStatus(orgId)
}

/** Admin (the RPC gate). Imported records stay. */
export async function disconnectLinear(orgId: string, actor: string): Promise<void> {
  const connection = await connectionForOrg(orgId)
  if (!connection) return
  await db
    .update(linearConnection)
    .set({ status: "disconnected", token: null, disconnectedAt: new Date() })
    .where(eq(linearConnection.id, connection.id))
  await audit({ orgId, userId: actor, connectionId: connection.id, action: "disconnect" })
}

const webhookUrlFor = (token: string | null | undefined): string | null => {
  if (!token) return null
  const base = process.env.LINEAR_WEBHOOK_BASE_URL ?? process.env.BETTER_AUTH_URL ?? ""
  const path = `/api/integrations/linear/webhook?token=${encodeURIComponent(token)}`
  return base ? `${base.replace(/\/+$/, "")}${path}` : path
}

/** Sync state lives on the bindings now; the connection's own columns only
 *  carry connect-time errors. */
const syncHealth = async (connectionId: string) => {
  const bindings = await bindingsForConnection("linear", connectionId)
  const times = bindings.map((b) => b.lastSyncAt?.getTime() ?? 0).filter((t) => t > 0)
  return {
    lastSyncAt: times.length > 0 ? new Date(Math.min(...times)) : null,
    lastError: bindings.find((b) => b.lastError)?.lastError ?? null,
  }
}

export async function linearStatus(orgId: string): Promise<LinearStatus> {
  const connection = await connectionForOrg(orgId)
  // Linear auth is a per-org key (no server-side OAuth creds), so it is never
  // "disabled" the way Google is — `configured` is always true.
  if (connection?.status !== "connected")
    return {
      configured: true,
      connected: false,
      viewerId: null,
      viewerName: null,
      lastSyncAt: null,
      lastError: null,
      webhookUrl: null,
      webhookConfigured: false,
    }
  const health = await syncHealth(connection.id)
  return {
    configured: true,
    connected: true,
    viewerId: connection.viewerId,
    viewerName: connection.viewerName,
    lastSyncAt: health.lastSyncAt?.toISOString() ?? null,
    lastError: health.lastError,
    webhookUrl: webhookUrlFor(connection.webhookToken),
    webhookConfigured: Boolean(connection.webhookSecret),
  }
}

// ── the connector ─────────────────────────────────────────────────────────────

/** Linear's stable workflow-state taxonomy — a closed set, so it maps cleanly
 *  onto a KM `enum` field (which a Kanban widget groups into columns). Issue
 *  state NAMES are team-defined and open-ended, so we mirror the `type`. */
const LINEAR_STATE_TYPES = ["backlog", "unstarted", "started", "completed", "canceled"] as const
const KNOWN_STATE_TYPES = new Set<string>(LINEAR_STATE_TYPES)

/**
 * The org-local concept synced issues mirror into, so the generic List/Kanban/
 * Calendar widgets can render them. Generic data fields only — never the raw
 * payload (PII minimization). Keyed by `linearId` (the issue uuid, stable);
 * `identifier` ("ENG-123") is what records were keyed by before, so it is the
 * adoption key that links those existing records instead of duplicating them.
 */
const TICKET_CONCEPT: ProvisionConceptSpec = {
  name: "Linear - Ticket",
  pluralName: "Linear - Tickets",
  description: "Issues synced from Linear.",
  icon: "lucide:Triangle",
  color: "#8b5cf6",
  managedBy: "linear",
  titleFieldKey: "title",
  // Each member's open tickets show in their task list.
  taskSource: {
    assigneeKey: "assignedTo",
    statusKey: "status",
    closedValues: ["completed", "canceled"],
    dueKey: "dueDate",
  },
  fields: [
    { key: "identifier", name: "Identifier", kind: "text", config: { unique: true }, icon: "🔖" },
    { key: "title", name: "Title", kind: "text" },
    { key: "status", name: "Status", kind: "enum", config: { options: [...LINEAR_STATE_TYPES] } },
    { key: "assignee", name: "Assignee", kind: "text", icon: "👤" },
    // The assignee as a Kahuna member (matched by email); empty when they aren't one.
    { key: "assignedTo", name: "Assigned to", kind: "user", icon: "👤" },
    { key: "dueDate", name: "Due date", kind: "date", icon: "📅" },
    { key: "team", name: "Team", kind: "text" },
    { key: "priority", name: "Priority", kind: "number" },
    { key: "url", name: "URL", kind: "text" },
    { key: "updatedAt", name: "Updated", kind: "date", icon: "📅" },
    { key: "linearId", name: "Linear ID", kind: "text", config: { unique: true } },
  ],
}

/** A Linear issue node → the generic shape. `null` clears a field (an issue whose
 *  assignee was removed must lose it here too); an unknown state type is left alone. */
const issueToExternal = (
  node: LinearIssueNode,
  members: ReadonlyMap<string, string>,
): ExternalRecord => {
  const stateType = node.state?.type
  return {
    externalId: node.id,
    updatedAt: node.updatedAt ? new Date(node.updatedAt) : null,
    values: {
      linearId: node.id,
      identifier: node.identifier ?? null,
      title: node.title ?? null,
      status: stateType ? (KNOWN_STATE_TYPES.has(stateType) ? stateType : undefined) : null,
      assignee: node.assignee?.name ?? null,
      assignedTo: memberFor(members, node.assignee?.email),
      dueDate: node.dueDate ?? null,
      team: node.team?.key ?? null,
      priority: typeof node.priority === "number" ? node.priority : null,
      url: node.url ?? null,
      updatedAt: node.updatedAt ?? null,
    },
  }
}

type LinearConn = typeof linearConnection.$inferSelect

/** Issue nodes → the generic shape, assignees resolved to members in one query. */
const toExternals = async (conn: LinearConn, nodes: ReadonlyArray<LinearIssueNode>) => {
  const members = await membersByEmail(
    conn.orgId,
    nodes.map((n) => n.assignee?.email),
  )
  return nodes.map((n) => issueToExternal(n, members))
}
const toExternal = async (conn: LinearConn, node: LinearIssueNode) =>
  (await toExternals(conn, [node]))[0] as ExternalRecord

// ── two-way push ───────────────────────────────────────────────────────────

const TEAM_BY_KEY_QUERY = `query TeamByKey($key: String!) {
  teams(filter: { key: { eq: $key } }, first: 1) { nodes { id key } }
}`

const TEAM_STATE_QUERY = `query TeamState($id: String!, $type: String!) {
  team(id: $id) { states(filter: { type: { eq: $type } }, first: 1) { nodes { id } } }
}`

const ISSUE_TEAM_QUERY = `query IssueTeam($id: String!) { issue(id: $id) { team { id } } }`

const teamIdForKey = async (conn: LinearConn, key: string) => {
  const data = await linearGraphQL<{ teams?: { nodes?: Array<{ id: string }> } }>(
    tokenFor(conn),
    TEAM_BY_KEY_QUERY,
    { key },
  )
  const id = data.teams?.nodes?.[0]?.id
  if (!id) throw new SyncFatal(`Linear has no team "${key}"`)
  return id
}

/** The team's first workflow state of a state TYPE — what `status` mirrors. */
const stateIdFor = async (conn: LinearConn, teamId: string, type: string) => {
  const data = await linearGraphQL<{
    team?: { states?: { nodes?: Array<{ id: string }> } }
  }>(tokenFor(conn), TEAM_STATE_QUERY, { id: teamId, type })
  const id = data.team?.states?.nodes?.[0]?.id
  if (!id) throw new SyncFatal(`Linear team has no "${type}" workflow state`)
  return id
}

/** Writable ticket values → Linear's IssueCreate/IssueUpdate input. */
const issueInput = async (
  conn: LinearConn,
  values: Readonly<Record<string, unknown>>,
  currentTeamId: () => Promise<string>,
) => {
  const input: Record<string, unknown> = {}
  if ("title" in values) {
    const title = typeof values.title === "string" ? values.title.trim() : ""
    if (!title) throw new SyncFatal("a Linear issue needs a title")
    input.title = title
  }
  if ("priority" in values)
    input.priority = typeof values.priority === "number" ? values.priority : 0
  let teamId: string | null = null
  if (typeof values.team === "string" && values.team) {
    teamId = await teamIdForKey(conn, values.team)
    input.teamId = teamId
  }
  if (typeof values.status === "string" && values.status) {
    input.stateId = await stateIdFor(conn, teamId ?? (await currentTeamId()), values.status)
  }
  return input
}

/** Re-pull overlap for incremental runs: `updatedAt >= since - 1 min`, so an
 *  issue saved while a run was paging is never skipped. Re-applying is a no-op. */
const INCREMENTAL_OVERLAP_MS = 60_000

/** Within-run page state: Linear's cursor + the newest `updatedAt` seen so far,
 *  which becomes the next incremental run's `since`. */
type IssuePage = { readonly after: string | null; readonly max: string | null }

export const linearConnector: Connector<LinearConn> = {
  id: "linear",
  label: "Linear",
  // Disconnected → nothing to sync. Whether it syncs is each binding's own switch.
  connection: async (id) => {
    const [row] = await db.select().from(linearConnection).where(eq(linearConnection.id, id))
    return row?.status === "connected" && row.token ? row : null
  },
  activeConnections: async () => {
    const rows = await db
      .select()
      .from(linearConnection)
      .where(eq(linearConnection.status, "connected"))
    return rows.filter((row) => row.token)
  },
  ref: (conn) => ({ id: conn.id, orgId: conn.orgId, userId: conn.userId }),
  sync: {
    objects: [
      {
        type: "issue",
        concept: TICKET_CONCEPT,
        externalIdKey: "linearId",
        adoptByKey: "identifier",
        pull: async (conn, { since, page }) => {
          const state = (page as IssuePage | null) ?? { after: null, max: null }
          const filter =
            typeof since === "string"
              ? {
                  updatedAt: {
                    gte: new Date(Date.parse(since) - INCREMENTAL_OVERLAP_MS).toISOString(),
                  },
                }
              : {}
          const data: {
            issues?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
              nodes?: LinearIssueNode[]
            }
          } = await linearGraphQL(tokenFor(conn), ISSUES_QUERY, { after: state.after, filter })
          const nodes = (data.issues?.nodes ?? []).filter((n) => n?.id)
          let max = state.max
          for (const n of nodes) if (n.updatedAt && (!max || n.updatedAt > max)) max = n.updatedAt
          const after = data.issues?.pageInfo?.hasNextPage
            ? (data.issues.pageInfo.endCursor ?? null)
            : null
          return {
            records: await toExternals(conn, nodes),
            nextPage: after ? ({ after, max } satisfies IssuePage) : null,
            nextSince: max ?? since,
          }
        },
        browse: async (conn, { search, page, limit }) => {
          const data: {
            issues?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
              nodes?: LinearIssueNode[]
            }
          } = await linearGraphQL(tokenFor(conn), BROWSE_QUERY, {
            first: limit,
            after: page,
            filter: search ? { title: { containsIgnoreCase: search } } : {},
          })
          return {
            records: await toExternals(
              conn,
              (data.issues?.nodes ?? []).filter((n) => n?.id),
            ),
            nextPage: data.issues?.pageInfo?.hasNextPage
              ? (data.issues.pageInfo.endCursor ?? null)
              : null,
          }
        },
        fetchOne: async (conn, externalId) => {
          try {
            const data = await linearGraphQL<{
              issue?: (LinearIssueNode & { archivedAt?: string | null; trashed?: boolean }) | null
            }>(tokenFor(conn), ISSUE_QUERY, { id: externalId })
            const issue = data.issue
            if (!issue?.id || issue.archivedAt || issue.trashed) return null
            return toExternal(conn, issue)
          } catch (e) {
            // A deleted issue is a GraphQL "Entity not found", not an HTTP 404.
            if (/not found/i.test(String((e as Error)?.message))) return null
            throw e
          }
        },
        push: {
          // `assignee` is a display name (no reliable id mapping) and stays read-only.
          writable: ["title", "status", "priority", "team"],
          create: async (conn, values) => {
            const input = await issueInput(conn, values, async () => {
              throw new SyncFatal("a Linear issue needs a team")
            })
            if (!input.teamId) throw new SyncFatal("a Linear issue needs a team")
            const data = await linearGraphQL<{
              issueCreate?: { success?: boolean; issue?: LinearIssueNode | null }
            }>(tokenFor(conn), ISSUE_CREATE_MUTATION, { input })
            const issue = data.issueCreate?.issue
            if (!issue?.id) throw new Error("Linear issueCreate returned no issue")
            return toExternal(conn, issue)
          },
          update: async (conn, issueId, changes) => {
            const input = await issueInput(conn, changes, async () => {
              const data = await linearGraphQL<{ issue?: { team?: { id?: string } | null } }>(
                tokenFor(conn),
                ISSUE_TEAM_QUERY,
                { id: issueId },
              )
              const id = data.issue?.team?.id
              if (!id) throw new SyncFatal(`Linear issue ${issueId} has no team`)
              return id
            })
            const data = await linearGraphQL<IssueUpdateResult>(
              tokenFor(conn),
              ISSUE_UPDATE_MUTATION,
              { id: issueId, input },
            )
            const issue = data.issueUpdate?.issue
            if (!issue?.id) throw new Error("Linear issueUpdate returned no issue")
            return toExternal(conn, issue)
          },
        },
      },
    ],
  },
  webhook: {
    /**
     * The org is resolved from a per-connection token (Linear's payload carries no
     * org reference); the HMAC-SHA256 of the raw body against `linear-signature` is
     * the authenticator. Only Issue events matter, and only as "re-fetch this id".
     */
    receive: async (req, rawText) => {
      const url = new URL(req.url)
      // Header preferred, `?token=` still accepted for already-wired webhooks. This
      // token only ROUTES to the connection; the HMAC below is the authenticator.
      const token = webhookTokenFrom(req, url)
      if (!token) return webhookRejected("linear", req, "MISSING_TOKEN", 401)
      const [connection] = await db
        .select()
        .from(linearConnection)
        .where(
          and(eq(linearConnection.webhookToken, token), eq(linearConnection.status, "connected")),
        )
        .limit(1)
      if (!connection) return webhookRejected("linear", req, "BAD_TOKEN", 403)
      const secret = decryptToken(connection.webhookSecret)
      if (!secret) return json({ error: "WEBHOOK_SECRET_NOT_CONFIGURED" }, 400)
      const signature = req.headers.get("linear-signature") ?? ""
      const expected = createHmac("sha256", secret).update(rawText).digest("hex")
      const valid =
        signature.length === expected.length &&
        timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
      if (!valid) return webhookRejected("linear", req, "INVALID_SIGNATURE", 401)

      let body: { action?: unknown; type?: unknown; data?: { id?: unknown } | null } = {}
      try {
        body = rawText ? JSON.parse(rawText) : {}
      } catch {
        body = {}
      }
      const entityType = typeof body.type === "string" ? body.type : null
      const entityId = typeof body.data?.id === "string" ? body.data.id : null
      const action = typeof body.action === "string" ? body.action : null
      await audit({
        orgId: connection.orgId,
        userId: connection.userId,
        connectionId: connection.id,
        action: "webhook",
        subjectKind: entityType,
        subjectId: entityId,
        detail: { action },
      })
      return {
        conn: connection,
        dedupeKey: `sha:${connection.id}:${createHash("sha256").update(rawText).digest("base64url")}`,
        changes:
          entityType === "Issue" && entityId ? [{ objectType: "issue", externalId: entityId }] : [],
        summary: { action, entityType, entityId },
      }
    },
  },
}

registerConnector(linearConnector)

export const handleLinearWebhook = (req: Request) => receiveWebhook(linearConnector, req)

/** Mirror an issue a write-back just returned, without waiting for the webhook. */
const mirrorIssue = async (conn: LinearConn, node: LinearIssueNode) => {
  if (!node?.id) return
  const object = linearConnector.sync!.objects[0]!
  const binding = await ensureBinding(linearConnector, conn, object)
  // Off, or left out of its Records: the sync isn't ours to update.
  if (!isLive(binding) || !(await inScope(binding, [node.id])).has(node.id)) return
  await applyRemote(binding, linearConnector.ref(conn), await toExternal(conn, node))
}

// ── write-back ──────────────────────────────────────────────────────────────

type IssueUpdateResult = { issueUpdate?: { success?: boolean; issue?: LinearIssueNode | null } }

/**
 * Push a field change back to Linear via `issueUpdate`. Generic input (stateId,
 * assigneeId, title, priority, …) — the caller decides what to set. On success
 * the returned issue node is re-mirrored so the local row stays consistent.
 */
export async function updateLinearIssue(
  conn: LinearConn,
  issueId: string,
  input: Record<string, unknown>,
): Promise<LinearIssueNode | null> {
  const token = tokenFor(conn)
  const data = await linearGraphQL<IssueUpdateResult>(token, ISSUE_UPDATE_MUTATION, {
    id: issueId,
    input,
  })
  const issue = data.issueUpdate?.issue ?? null
  if (issue) await mirrorIssue(conn, issue)
  return issue
}

/**
 * Move an issue into its team's first `completed`-type workflow state — the
 * Linear equivalent of "closing". Resolves the target state generically rather
 * than hardcoding a state name, then delegates to `updateLinearIssue`.
 */
export async function closeLinearIssue(
  conn: LinearConn,
  issueId: string,
): Promise<LinearIssueNode | null> {
  const token = tokenFor(conn)
  const data = await linearGraphQL<{
    issue?: { team?: { states?: { nodes?: Array<{ id: string }> } } }
  }>(token, ISSUE_CLOSE_QUERY, { id: issueId })
  const stateId = data.issue?.team?.states?.nodes?.[0]?.id
  if (!stateId) {
    const err = new Error("No completed workflow state found for issue's team")
    ;(err as Error & { code?: string }).code = "NO_COMPLETED_STATE"
    throw err
  }
  return updateLinearIssue(conn, issueId, { stateId })
}

/**
 * Add a comment to an issue. The cheapest write-back: `issueId` + `body`, no id
 * resolution. Deliberately NOT re-mirrored — comments have no local table and no
 * place in `TICKET_CONCEPT`, so the only trace is the audit row.
 */
export async function commentOnLinearIssue(
  conn: LinearConn,
  issueId: string,
  body: string,
): Promise<{ id: string; url?: string | null } | null> {
  const data = await linearGraphQL<{
    commentCreate?: { success?: boolean; comment?: { id: string; url?: string | null } | null }
  }>(tokenFor(conn), COMMENT_CREATE_MUTATION, { input: { issueId, body } })
  return data.commentCreate?.comment ?? null
}

/** Create an issue. `teamId` is mandatory in Linear's schema — there is no
 *  workspace default — so the caller must resolve one (see `listLinearTeams`). */
export async function createLinearIssue(
  conn: LinearConn,
  input: { teamId: string; title: string; description?: string },
): Promise<LinearIssueNode | null> {
  const data = await linearGraphQL<{
    issueCreate?: { success?: boolean; issue?: LinearIssueNode | null }
  }>(tokenFor(conn), ISSUE_CREATE_MUTATION, { input })
  const issue = data.issueCreate?.issue ?? null
  if (issue) await mirrorIssue(conn, issue)
  return issue
}

/** The workspace's teams, for a `createIssue` team picker. Not cached in a table:
 *  teams are few and change rarely, and a cache would be one more thing to sync. */
export async function listLinearTeams(
  conn: LinearConn,
): Promise<Array<{ id: string; key: string; name: string }>> {
  const data = await linearGraphQL<{
    teams?: { nodes?: Array<{ id: string; key: string; name: string }> }
  }>(tokenFor(conn), TEAMS_QUERY)
  return data.teams?.nodes ?? []
}

type LinearUserNode = { id: string; name?: string | null; email?: string | null }

/**
 * Linear user id for an email, or null when nobody matches.
 *
 * Tries the server-side filter first, then falls back to paging the member list
 * and matching in memory. The fallback is not paranoia: `UserFilter`'s comparator
 * shape is the one part of this we could not confirm from the published schema,
 * and a wrong guess would otherwise turn every assign into a silent miss.
 * Comparison is case-insensitive — addresses are, and KM does not normalize.
 */
export async function linearUserIdForEmail(
  conn: LinearConn,
  email: string,
): Promise<string | null> {
  const token = tokenFor(conn)
  const wanted = email.trim().toLowerCase()
  if (!wanted) return null
  try {
    const data = await linearGraphQL<{ users?: { nodes?: LinearUserNode[] } }>(
      token,
      USER_BY_EMAIL_QUERY,
      { email: email.trim() },
    )
    const hit = data.users?.nodes?.[0]
    if (hit?.id) return hit.id
  } catch {
    // Fall through to the page-and-match path below.
  }
  let after: string | null = null
  for (let page = 0; page < 8; page += 1) {
    const data: {
      users?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: LinearUserNode[] }
    } = await linearGraphQL(token, USERS_PAGE_QUERY, { after })
    const hit = data.users?.nodes?.find((u) => u.email?.trim().toLowerCase() === wanted)
    if (hit?.id) return hit.id
    if (!data.users?.pageInfo?.hasNextPage) break
    after = data.users.pageInfo.endCursor ?? null
    if (!after) break
  }
  return null
}

/**
 * Linear's global issue uuid for a KM record, or null when the record isn't a
 * mirrored ticket. The link IS the identity: no field lookup, no second table.
 */
export async function linearIssueIdForRecordVersion(
  conn: LinearConn,
  recordVersion: { readonly recordId: string },
): Promise<string | null> {
  const { rows } = await pool.query<{ external_id: string }>(
    `SELECT l.external_id FROM integration_link l
       JOIN integration_binding b ON b.id = l.binding_id
      WHERE b.connector = 'linear' AND b.connection_id = $1 AND b.object_type = 'issue'
        AND l.record_id = $2 AND l.external_id IS NOT NULL AND l.remote_deleted_at IS NULL
      LIMIT 1`,
    [conn.id, recordVersion.recordId],
  )
  return rows[0]?.external_id ?? null
}

export async function updateLinearIssueForRequest(req: Request, issueId: string) {
  const org = await resolveAdmin(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  const connection = await connectionForOrg(org.orgId)
  if (connection?.status !== "connected") return json({ error: "NO_LINEAR_CONNECTION" }, 404)
  const body = (await req.json().catch(() => null)) as { input?: Record<string, unknown> } | null
  const input = body?.input
  if (!input || typeof input !== "object") return json({ error: "INPUT_REQUIRED" }, 400)
  try {
    const issue = await updateLinearIssue(connection, issueId, input)
    await audit({
      orgId: org.orgId,
      userId: org.actor,
      connectionId: connection.id,
      action: "writeback.update",
      subjectKind: "Issue",
      subjectId: issueId,
    })
    return json({ ok: true, issue })
  } catch (error) {
    return json(
      { error: "WRITE_BACK_FAILED", detail: connectorFailure("linear", "writeback.update", error) },
      502,
    )
  }
}

export async function closeLinearIssueForRequest(req: Request, issueId: string) {
  const org = await resolveAdmin(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  const connection = await connectionForOrg(org.orgId)
  if (connection?.status !== "connected") return json({ error: "NO_LINEAR_CONNECTION" }, 404)
  try {
    const issue = await closeLinearIssue(connection, issueId)
    await audit({
      orgId: org.orgId,
      userId: org.actor,
      connectionId: connection.id,
      action: "writeback.close",
      subjectKind: "Issue",
      subjectId: issueId,
    })
    return json({ ok: true, issue })
  } catch (error) {
    const code = (error as Error & { code?: string }).code
    if (code === "NO_COMPLETED_STATE") return json({ error: code }, 400)
    return json(
      { error: "WRITE_BACK_FAILED", detail: connectorFailure("linear", "writeback.close", error) },
      502,
    )
  }
}
