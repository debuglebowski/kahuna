import type { ZeroConnectResult, ZeroStatus } from "@kahunalabs/contract"
import { eq } from "drizzle-orm"
import { zeroConnection } from "#db"
import { db } from "./db"
import type {
  BrowsePage,
  BrowseRequest,
  Connector,
  ExternalRecord,
  PullPage,
  PullRequest,
} from "./integrations/connector"
import { decryptToken, encryptToken } from "./integrations/crypto"
import { connectorFailure } from "./integrations/errors"
import { sleepBeforeRetry } from "./integrations/http"
import type { ProvisionConceptSpec } from "./integrations/records"
import { IntegrationRefused } from "./integrations/refused"
import {
  bindingsForConnection,
  registerConnector,
  SyncFatal,
  syncConnection,
} from "./integrations/sync"

/**
 * Zero CRM (zero.inc) — companies, contacts and deals, one-way or two-way.
 *
 * Auth is a Zero API key (Bearer), stored encrypted, org-wide, bound to ONE
 * Zero workspace. Zero's REST API (docs.zero.inc/developers/api) pages by
 * offset, filters with a JSON `where`, and has no webhooks — so changes arrive
 * by the reconcile tick (every 5 min) and a daily full snapshot sweeps away
 * deletions. Everything else (links, cursors, conflicts, push queue) is the
 * generic machinery's.
 *
 * Offset paging over a live table can skip a row when an earlier one disappears
 * mid-run, and a skipped row in a FULL run would be archived here. So each page
 * re-reads the last `PAGE_OVERLAP` rows of the previous one: re-applying a row
 * is a no-op, missing one is not.
 */

const ZERO_API_URL = "https://api.zero.inc"
const PAGE_SIZE = 100
const PAGE_OVERLAP = 10
/** Incremental runs re-read `updatedAt >= since - 1 min` (clock skew, races). */
const INCREMENTAL_OVERLAP_MS = 60_000
const STAGE_CACHE_MS = 5 * 60_000

type ZeroConn = typeof zeroConnection.$inferSelect

type ZeroFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>
let zeroFetch: ZeroFetch = fetch

export const setZeroFetchForTest = (next: ZeroFetch) => {
  zeroFetch = next
}

type Query = Readonly<Record<string, string | number | object | undefined>>

/**
 * One authenticated Zero call. 429/5xx retry 3× honouring `Retry-After`. A
 * 400/409 is a request Zero will never accept as sent → `SyncFatal` (no retry
 * storm), carrying only Zero's stable error `code`, never its prose.
 */
export async function zeroRequest<T>(
  token: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  opts: { readonly query?: Query; readonly body?: unknown } = {},
  attempt = 0,
): Promise<T> {
  const url = new URL(path, ZERO_API_URL)
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined) continue
    url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v))
  }
  const res = await zeroFetch(url.toString(), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    await sleepBeforeRetry(res, attempt)
    return zeroRequest<T>(token, method, path, opts, attempt + 1)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    if (res.status === 400 || res.status === 409) {
      let code = "bad_request"
      try {
        code = String((JSON.parse(detail) as { code?: unknown }).code ?? code)
      } catch {}
      console.error(`[integrations/zero] ${method} ${url.pathname} ${res.status}: ${detail}`)
      throw new SyncFatal(`Zero rejected the request (${code}).`)
    }
    const err = new Error(`Zero API ${res.status}: ${detail}`)
    ;(err as Error & { status?: number }).status = res.status
    throw err
  }
  const text = await res.text()
  return (text ? JSON.parse(text) : {}) as T
}

const tokenFor = (conn: ZeroConn): string => {
  const token = decryptToken(conn.token)
  if (!token) throw new Error("Zero connection has no API key")
  return token
}

// ── wire shapes ───────────────────────────────────────────────────────────────

type ZeroRow = {
  readonly id: string
  readonly updatedAt?: string | null
  readonly archived?: boolean | null
  readonly [k: string]: unknown
}
type ListBody = { readonly data?: ReadonlyArray<ZeroRow>; readonly total?: number }
type OneBody = { readonly data?: ZeroRow | null }

interface Stage {
  readonly id: string
  readonly name: string
  readonly type: string | null
  readonly pipelineId: string | null
}

// ── lookups (stage names, company names) ──────────────────────────────────────

const stageCache = new Map<string, { at: number; stages: ReadonlyArray<Stage> }>()

const stagesFor = async (conn: ZeroConn, fresh = false): Promise<ReadonlyArray<Stage>> => {
  const hit = stageCache.get(conn.id)
  if (!fresh && hit && Date.now() - hit.at < STAGE_CACHE_MS) return hit.stages
  const stages: Stage[] = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await zeroRequest<ListBody>(tokenFor(conn), "GET", "/api/pipelineStages", {
      query: {
        where: { workspaceId: conn.workspaceId },
        fields: "id,name,type,pipelineId,archived",
        limit: PAGE_SIZE,
        offset,
      },
    })
    const rows = page.data ?? []
    for (const r of rows) {
      if (r.archived) continue
      stages.push({
        id: r.id,
        name: String(r.name ?? ""),
        type: typeof r.type === "string" ? r.type : null,
        pipelineId: typeof r.pipelineId === "string" ? r.pipelineId : null,
      })
    }
    if (rows.length < PAGE_SIZE) break
  }
  stageCache.set(conn.id, { at: Date.now(), stages })
  return stages
}

/** A stage NAME → its uuid, within the deal's pipeline when known. */
const stageIdFor = async (conn: ZeroConn, name: string, pipelineId: string | null) => {
  const match = (stages: ReadonlyArray<Stage>) =>
    stages.filter(
      (s) =>
        s.name.trim().toLowerCase() === name.trim().toLowerCase() &&
        (pipelineId === null || s.pipelineId === pipelineId),
    )
  let hits = match(await stagesFor(conn))
  if (hits.length === 0) hits = match(await stagesFor(conn, true))
  if (hits.length === 0) throw new SyncFatal(`Zero has no deal stage named "${name}"`)
  if (hits.length > 1) throw new SyncFatal(`Zero has several deal stages named "${name}"`)
  return hits[0]!.id
}

const companyNames = async (conn: ZeroConn, ids: ReadonlyArray<string>) => {
  const out = new Map<string, string>()
  const unique = [...new Set(ids)]
  for (let i = 0; i < unique.length; i += PAGE_SIZE) {
    const chunk = unique.slice(i, i + PAGE_SIZE)
    const page = await zeroRequest<ListBody>(tokenFor(conn), "GET", "/api/companies", {
      query: { where: { id: { $in: chunk } }, fields: "id,name", limit: PAGE_SIZE },
    })
    for (const r of page.data ?? []) out.set(r.id, String(r.name ?? ""))
  }
  return out
}

// ── objects ───────────────────────────────────────────────────────────────────

const str = (v: unknown): string | null =>
  v === null || v === undefined || v === "" ? null : String(v)
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
/** KM dates may carry a time; Zero's deal dates are plain `YYYY-MM-DD`. */
const day = (v: unknown): string | null => {
  const s = str(v)
  return s ? s.slice(0, 10) : null
}

const STAGE_TYPES = ["lead", "in-progress", "won", "lost"] as const

interface ZeroObject {
  readonly type: "company" | "contact" | "deal"
  readonly path: string
  readonly concept: ProvisionConceptSpec
  /** Wire rows → generic records (async: resolves stage/company names). */
  readonly toExternal: (conn: ZeroConn, rows: ReadonlyArray<ZeroRow>) => Promise<ExternalRecord[]>
  readonly writable: ReadonlyArray<string>
  /** Writable KM keys → Zero body. `dealId` set on update (stage lookup). */
  readonly toBody: (
    conn: ZeroConn,
    values: Readonly<Record<string, unknown>>,
    dealId: string | null,
  ) => Promise<Record<string, unknown>>
}

const pick = (
  values: Readonly<Record<string, unknown>>,
  map: Readonly<Record<string, (v: unknown) => unknown>>,
) => {
  const out: Record<string, unknown> = {}
  for (const [key, convert] of Object.entries(map))
    if (key in values && values[key] !== undefined) out[key] = convert(values[key])
  return out
}

const COMPANY: ZeroObject = {
  type: "company",
  path: "/api/companies",
  concept: {
    name: "Zero - Company",
    pluralName: "Zero - Companies",
    description: "Companies synced from Zero.",
    icon: "lucide:Building2",
    color: "#0ea5e9",
    managedBy: "zero",
    titleFieldKey: "name",
    fields: [
      { key: "name", name: "Name", kind: "text" },
      { key: "domain", name: "Domain", kind: "text" },
      { key: "linkedin", name: "LinkedIn", kind: "text" },
      { key: "description", name: "Description", kind: "text" },
      { key: "updatedAt", name: "Updated", kind: "date", icon: "📅" },
      { key: "zeroId", name: "Zero ID", kind: "text", config: { unique: true } },
    ],
  },
  toExternal: async (_conn, rows) =>
    rows.map((r) => ({
      externalId: r.id,
      updatedAt: r.updatedAt ? new Date(r.updatedAt) : null,
      values: {
        zeroId: r.id,
        name: str(r.name),
        domain: str(r.domain),
        linkedin: str(r.linkedin),
        description: str(r.description),
        updatedAt: str(r.updatedAt),
      },
    })),
  writable: ["name", "domain", "linkedin", "description"],
  toBody: async (_conn, values) =>
    pick(values, { name: str, domain: str, linkedin: str, description: str }),
}

const CONTACT: ZeroObject = {
  type: "contact",
  path: "/api/contacts",
  concept: {
    name: "Zero - Contact",
    pluralName: "Zero - Contacts",
    description: "Contacts synced from Zero.",
    icon: "lucide:UserRound",
    color: "#0ea5e9",
    managedBy: "zero",
    titleFieldKey: "name",
    fields: [
      { key: "name", name: "Name", kind: "text" },
      { key: "email", name: "Email", kind: "text", icon: "✉️" },
      { key: "title", name: "Job title", kind: "text" },
      { key: "phone", name: "Phone", kind: "text" },
      { key: "linkedin", name: "LinkedIn", kind: "text" },
      { key: "company", name: "Company", kind: "text" },
      { key: "updatedAt", name: "Updated", kind: "date", icon: "📅" },
      { key: "zeroId", name: "Zero ID", kind: "text", config: { unique: true } },
    ],
  },
  toExternal: async (conn, rows) => {
    const ids = rows.map((r) => r.companyId).filter((v): v is string => typeof v === "string")
    const names = ids.length > 0 ? await companyNames(conn, ids) : new Map<string, string>()
    return rows.map((r) => ({
      externalId: r.id,
      updatedAt: r.updatedAt ? new Date(r.updatedAt) : null,
      values: {
        zeroId: r.id,
        name: str(r.name),
        email: str(r.email),
        title: str(r.title),
        phone: str(r.phone),
        linkedin: str(r.linkedin),
        company: typeof r.companyId === "string" ? (names.get(r.companyId) ?? null) : null,
        updatedAt: str(r.updatedAt),
      },
    }))
  },
  writable: ["name", "email", "title", "phone", "linkedin"],
  toBody: async (_conn, values) =>
    pick(values, { name: str, email: str, title: str, phone: str, linkedin: str }),
}

const DEAL: ZeroObject = {
  type: "deal",
  path: "/api/deals",
  concept: {
    name: "Zero - Deal",
    pluralName: "Zero - Deals",
    description: "Deals synced from Zero.",
    icon: "lucide:Handshake",
    color: "#0ea5e9",
    managedBy: "zero",
    titleFieldKey: "name",
    fields: [
      { key: "name", name: "Name", kind: "text" },
      { key: "stage", name: "Stage", kind: "text" },
      {
        key: "stageType",
        name: "Stage type",
        kind: "enum",
        config: { options: [...STAGE_TYPES] },
      },
      { key: "value", name: "Value", kind: "number" },
      { key: "confidence", name: "Confidence", kind: "number" },
      { key: "closeDate", name: "Close date", kind: "date", icon: "📅" },
      { key: "company", name: "Company", kind: "text" },
      { key: "updatedAt", name: "Updated", kind: "date", icon: "📅" },
      { key: "zeroId", name: "Zero ID", kind: "text", config: { unique: true } },
    ],
  },
  toExternal: async (conn, rows) => {
    const ids = rows.map((r) => r.companyId).filter((v): v is string => typeof v === "string")
    const names = ids.length > 0 ? await companyNames(conn, ids) : new Map<string, string>()
    const needStages = rows.some((r) => typeof r.stage === "string")
    let stages = needStages ? await stagesFor(conn) : []
    // A stage created since the cache filled → refresh once.
    if (rows.some((r) => typeof r.stage === "string" && !stages.some((s) => s.id === r.stage)))
      stages = await stagesFor(conn, true)
    return rows.map((r) => {
      const stage = stages.find((s) => s.id === r.stage)
      return {
        externalId: r.id,
        updatedAt: r.updatedAt ? new Date(r.updatedAt) : null,
        values: {
          zeroId: r.id,
          name: str(r.name),
          stage: stage?.name ?? null,
          stageType:
            stage?.type && (STAGE_TYPES as ReadonlyArray<string>).includes(stage.type)
              ? stage.type
              : null,
          value: num(r.value),
          confidence: num(r.confidence),
          closeDate: day(r.closeDate),
          company: typeof r.companyId === "string" ? (names.get(r.companyId) ?? null) : null,
          updatedAt: str(r.updatedAt),
        },
      }
    })
  },
  writable: ["name", "stage", "value", "confidence", "closeDate"],
  toBody: async (conn, values, dealId) => {
    const body = pick(values, { name: str, value: num, confidence: num, closeDate: day })
    if ("stage" in values && values.stage !== undefined) {
      const name = str(values.stage)
      if (name === null) {
        if (dealId) throw new SyncFatal("a Zero deal must have a stage")
      } else {
        let pipelineId: string | null = null
        if (dealId) {
          const deal = await zeroRequest<OneBody>(tokenFor(conn), "GET", `/api/deals/${dealId}`, {
            query: { fields: "id,pipelineId" },
          })
          pipelineId = typeof deal.data?.pipelineId === "string" ? deal.data.pipelineId : null
        }
        body.stage = await stageIdFor(conn, name, pipelineId)
      }
    }
    return body
  },
}

const OBJECTS: ReadonlyArray<ZeroObject> = [COMPANY, CONTACT, DEAL]

/** Within-run state: the offset, and the newest `updatedAt` seen so far. */
type Page = { readonly offset: number; readonly max: string | null }

const pullObject =
  (object: ZeroObject) =>
  async (conn: ZeroConn, { since, page }: PullRequest): Promise<PullPage> => {
    const state = (page as Page | null) ?? { offset: 0, max: null }
    const incremental = typeof since === "string"
    const where = incremental
      ? {
          workspaceId: conn.workspaceId,
          updatedAt: {
            $gte: new Date(Date.parse(since) - INCREMENTAL_OVERLAP_MS).toISOString(),
          },
        }
      : // A full snapshot must return every LIVE object — the sweep archives the rest.
        { workspaceId: conn.workspaceId, archived: false }
    const body = await zeroRequest<ListBody>(tokenFor(conn), "GET", object.path, {
      query: {
        where,
        // Creation order: rows created mid-run land at the end, not mid-list.
        orderBy: incremental ? { updatedAt: "asc" } : { createdAt: "asc" },
        limit: PAGE_SIZE,
        offset: state.offset,
      },
    })
    const rows = (body.data ?? []).filter((r) => typeof r?.id === "string")
    let max = state.max
    for (const r of rows) if (r.updatedAt && (!max || r.updatedAt > max)) max = r.updatedAt
    const live = rows.filter((r) => !r.archived)
    const done = rows.length < PAGE_SIZE
    return {
      records: await object.toExternal(conn, live),
      deletedIds: rows.filter((r) => r.archived).map((r) => r.id),
      nextPage: done
        ? null
        : ({
            offset: state.offset + Math.max(rows.length - PAGE_OVERLAP, 1),
            max,
          } satisfies Page),
      nextSince: max ?? (incremental ? since : null),
    }
  }

/** Newest first, for picking records; `$contains` on the name when searching. */
const browseObject =
  (object: ZeroObject) =>
  async (conn: ZeroConn, req: BrowseRequest): Promise<BrowsePage> => {
    const offset = req.page ? Number(req.page) || 0 : 0
    const body = await zeroRequest<ListBody>(tokenFor(conn), "GET", object.path, {
      query: {
        where: {
          workspaceId: conn.workspaceId,
          archived: false,
          ...(req.search ? { name: { $contains: req.search } } : {}),
        },
        orderBy: { updatedAt: "desc" },
        limit: req.limit,
        offset,
      },
    })
    const rows = (body.data ?? []).filter((r) => typeof r?.id === "string" && !r.archived)
    return {
      records: await object.toExternal(conn, rows),
      nextPage: (body.data ?? []).length < req.limit ? null : String(offset + req.limit),
    }
  }

const fetchObject = (object: ZeroObject) => async (conn: ZeroConn, externalId: string) => {
  // A missing record is 200 + `{}` on Zero, not a 404.
  const body = await zeroRequest<OneBody>(tokenFor(conn), "GET", `${object.path}/${externalId}`)
  const row = body.data
  if (!row?.id || row.archived) return null
  const [ext] = await object.toExternal(conn, [row])
  return ext ?? null
}

export const zeroConnector: Connector<ZeroConn> = {
  id: "zero",
  label: "Zero",
  connection: async (id) => {
    const [row] = await db.select().from(zeroConnection).where(eq(zeroConnection.id, id))
    return row?.status === "connected" && row.token ? row : null
  },
  activeConnections: async () =>
    (await db.select().from(zeroConnection).where(eq(zeroConnection.status, "connected"))).filter(
      (r) => r.token,
    ),
  ref: (conn) => ({ id: conn.id, orgId: conn.orgId, userId: conn.userId }),
  sync: {
    // No webhooks: the reconcile tick is the only change feed.
    reconcileEveryMs: 5 * 60_000,
    objects: OBJECTS.map((object) => {
      const fetchOne = fetchObject(object)
      return {
        type: object.type,
        concept: object.concept,
        externalIdKey: "zeroId",
        pull: pullObject(object),
        browse: browseObject(object),
        fetchOne,
        push: {
          writable: object.writable,
          create: async (conn, values) => {
            const body = await object.toBody(conn, values, null)
            if (!str(body.name)) throw new SyncFatal(`a Zero ${object.type} needs a name`)
            const created = await zeroRequest<OneBody>(tokenFor(conn), "POST", object.path, {
              body: { ...body, workspaceId: conn.workspaceId },
            })
            if (!created.data?.id) throw new Error(`Zero create ${object.type} returned no record`)
            const [ext] = await object.toExternal(conn, [created.data])
            return ext!
          },
          update: async (conn, externalId, changes) => {
            const body = await object.toBody(
              conn,
              changes,
              object.type === "deal" ? externalId : null,
            )
            if (Object.keys(body).length > 0)
              await zeroRequest(tokenFor(conn), "PATCH", `${object.path}/${externalId}`, { body })
            // PATCH answers with the changed fields only — read the whole record back.
            const after = await fetchOne(conn, externalId)
            if (!after) throw new Error(`Zero ${object.type} ${externalId} vanished after update`)
            return after
          },
        },
      }
    }),
  },
}

registerConnector(zeroConnector)

// ── connect / status / disconnect / sync ──────────────────────────────────────

const connectionForOrg = async (orgId: string) => {
  const [row] = await db.select().from(zeroConnection).where(eq(zeroConnection.orgId, orgId))
  return row ?? null
}

/**
 * Connect the org to Zero with an API key. A key that sees several workspaces
 * and names none answers `chooseWorkspace` — call again with `workspaceId`.
 * The caller is an admin (the RPC gate).
 */
export async function connectZero(
  orgId: string,
  actor: string,
  input: { readonly apiKey: string; readonly workspaceId?: string | null },
): Promise<ZeroConnectResult> {
  const token = input.apiKey.trim()
  if (!token) throw new IntegrationRefused("API_KEY_REQUIRED", 400)

  let workspaces: Array<{ id: string; name: string }>
  try {
    const res = await zeroRequest<ListBody>(token, "GET", "/api/workspaces", {
      query: { fields: "id,name,archived", limit: PAGE_SIZE },
    })
    workspaces = (res.data ?? [])
      .filter((w) => typeof w.id === "string" && !w.archived)
      .map((w) => ({ id: w.id, name: String(w.name ?? w.id) }))
  } catch (error) {
    throw new IntegrationRefused("INVALID_API_KEY", 400, connectorFailure("zero", "connect", error))
  }
  if (workspaces.length === 0) throw new IntegrationRefused("NO_WORKSPACE", 400)
  const wanted = input.workspaceId ?? null
  const workspace = wanted
    ? workspaces.find((w) => w.id === wanted)
    : workspaces.length === 1
      ? workspaces[0]
      : undefined
  if (wanted && !workspace) throw new IntegrationRefused("UNKNOWN_WORKSPACE", 400)
  // Several workspaces and none picked yet → let the client ask which one.
  if (!workspace) return { kind: "chooseWorkspace", workspaces }

  const existing = await connectionForOrg(orgId)
  if (existing?.status === "connected" && existing.workspaceId !== workspace.id) {
    // Records are keyed by Zero id; another workspace would sweep them all away.
    throw new IntegrationRefused("WORKSPACE_CHANGE_UNSUPPORTED", 409)
  }
  const values = {
    orgId,
    userId: actor,
    token: encryptToken(token),
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    status: "connected",
    disconnectedAt: null,
  }
  const [connection] = existing
    ? await db
        .update(zeroConnection)
        .set(values)
        .where(eq(zeroConnection.id, existing.id))
        .returning()
    : await db.insert(zeroConnection).values(values).returning()
  if (!connection) throw new IntegrationRefused("CONNECTION_WRITE_FAILED", 500)
  stageCache.delete(connection.id)
  // Queued, not inline: the backfill can be large.
  await syncConnection(zeroConnector, connection)
  return { kind: "connected", status: await zeroStatus(orgId) }
}

/** Disconnect: the key is dropped; imported records stay. Admin (the RPC gate). */
export async function disconnectZero(orgId: string): Promise<void> {
  const connection = await connectionForOrg(orgId)
  if (!connection) return
  await db
    .update(zeroConnection)
    .set({ status: "disconnected", token: null, disconnectedAt: new Date() })
    .where(eq(zeroConnection.id, connection.id))
  stageCache.delete(connection.id)
}

export async function zeroStatus(orgId: string): Promise<ZeroStatus> {
  const connection = await connectionForOrg(orgId)
  if (connection?.status !== "connected")
    return { connected: false, workspaceName: null, lastSyncAt: null, lastError: null }
  const bindings = await bindingsForConnection("zero", connection.id)
  const times = bindings.map((b) => b.lastSyncAt?.getTime() ?? 0).filter((t) => t > 0)
  return {
    connected: true,
    workspaceName: connection.workspaceName,
    lastSyncAt: times.length > 0 ? new Date(Math.min(...times)).toISOString() : null,
    lastError: bindings.find((b) => b.lastError)?.lastError ?? null,
  }
}
