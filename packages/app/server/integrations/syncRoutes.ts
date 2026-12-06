import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import { listJobs, requeueJob } from "#engine"
import { pool } from "../db"
import { canConfigure } from "../policy"
import { AppRuntime } from "../runtime"
import { type OrgResolution, resolveAdmin, resolveOrg, runScoped } from "../session"
import { getRecord, updateRecord } from "../use-cases"
import {
  type MappingInput,
  MappingInvalid,
  mappingView,
  saveMapping,
  setBindingEnabled,
} from "./mapping"
import {
  browseRemote,
  includeNext,
  type PickChange,
  previewMapping,
  scopeView,
  setPicks,
  setScopeMode,
  stopSyncingRecord,
} from "./scope"
import { type Binding, bindingById, connectorById, enqueuePull, isLive } from "./sync"
import {
  listConflicts,
  pushableObject,
  recordSyncState,
  resolveConflict,
  type SyncConflict,
  setBindingMode,
} from "./twoWay"

/**
 * /api/integrations/sync/* — the connector-agnostic sync surface:
 *
 * "owner" = an admin, or the member whose connection the binding syncs (each
 * member's Google calendar is theirs to set up and enable).
 *
 *   GET  bindings                      synced objects + health (admin: all; else own)
 *   PUT  bindings/:id/enabled {enabled}  turn sync on / off — nothing syncs before (owner)
 *   POST bindings/:id/mode {mode}      one_way ⇄ two_way                            (owner)
 *   POST bindings/:id/sync             pull now                                     (owner)
 *   GET  bindings/:id/mapping          target concept + property→field map options (owner)
 *   PUT  bindings/:id/mapping          re-point: own concept (owner), member's (admin)
 *   POST bindings/:id/preview          a few remote objects as a mapping would land (owner)
 *   GET  bindings/:id/scope            Records scope: mode + picks                  (owner)
 *   PUT  bindings/:id/scope {mode}     all ⇄ selected                               (owner)
 *   GET  bindings/:id/remote           remote objects to pick from (?search, ?page) (owner)
 *   POST bindings/:id/picks {picks}    include / exclude / clear remote objects     (owner)
 *   POST bindings/:id/picks/next {count}  pick the next N newest                    (owner)
 *   POST records/:recordId/stop        stop syncing one record      (admin, or owner of all)
 *   GET  conflicts                     open conflicts, org-wide                     (admin)
 *   GET  records/:recordId             one record's pending fields + conflicts      (reader)
 *   POST conflicts/:id/resolve {keep}  "remote" settles; "local" re-applies + pushes (writer)
 *   GET  jobs                          dead sync jobs                               (admin)
 *   POST jobs/:id/retry                re-queue a dead sync job                     (admin)
 */

const json = (body: unknown, status = 200) => Response.json(body, { status })
const SYNC_JOB_PREFIX = "integration."

const runSql = <A>(f: (sql: PgClient.PgClient) => Effect.Effect<A, unknown>) =>
  AppRuntime.runPromise(Effect.flatMap(PgClient.PgClient, f))

/** The member whose connection a binding syncs (a Google calendar is its owner's). */
const bindingOwner = async (b: { connector: string; connectionId: string }) => {
  const connector = connectorById(b.connector)
  const conn = connector ? await connector.connection(b.connectionId).catch(() => null) : null
  return connector && conn ? connector.ref(conn).userId : null
}

type Caller = Extract<OrgResolution, { ok: true }> & { readonly admin: boolean }

/** Admins see every binding of the org; anyone else only their own connections'. */
const listBindings = async (caller: Caller) => {
  const orgId = caller.orgId
  const r = await pool.query<{
    id: string
    connector: string
    connection_id: string
    enabled: boolean
    object_type: string
    concept_id: string | null
    mode: "one_way" | "two_way"
    last_sync_at: Date | null
    last_full_sync_at: Date | null
    last_error: string | null
    pending: number
    conflicts: number
    concept_name: string | null
  }>(
    `SELECT b.id, b.connector, b.connection_id, b.enabled, b.object_type, b.concept_id, b.mode,
            b.last_sync_at,
            b.last_full_sync_at, b.last_error, c.name AS concept_name,
            (SELECT count(DISTINCT p.link_id)::int FROM integration_pending_change p
               JOIN integration_link l ON l.id = p.link_id WHERE l.binding_id = b.id) AS pending,
            (SELECT count(*)::int FROM integration_conflict x
               JOIN integration_link l ON l.id = x.link_id
              WHERE l.binding_id = b.id AND x.resolved_at IS NULL) AS conflicts
       FROM integration_binding b
       LEFT JOIN concepts c ON c.id::text = b.concept_id AND c.org_id = b.org_id
      WHERE b.org_id = $1
      ORDER BY b.connector, b.object_type, b.created_at`,
    [orgId],
  )
  const owners = await Promise.all(
    r.rows.map((row) =>
      bindingOwner({ connector: row.connector, connectionId: row.connection_id }),
    ),
  )
  const ownerIds = [...new Set(owners.filter((o): o is string => o !== null))]
  const names = new Map(
    (
      await pool.query<{ id: string; name: string }>(
        `SELECT id, name FROM bauth_user WHERE id = ANY($1::text[])`,
        [ownerIds],
      )
    ).rows.map((u) => [u.id, u.name]),
  )
  return r.rows.flatMap((row, i) => {
    const owner = owners[i] ?? null
    const mine = owner === caller.actor
    if (!caller.admin && !mine) return []
    const connector = connectorById(row.connector)
    return {
      id: row.id,
      connector: row.connector,
      connectorLabel: connector?.label ?? row.connector,
      objectType: row.object_type,
      enabled: row.enabled,
      mine,
      ownerName: owner ? (names.get(owner) ?? null) : null,
      conceptId: row.concept_id,
      conceptName: row.concept_name,
      mode: row.mode,
      canTwoWay: Boolean(connector?.sync?.objects.find((o) => o.type === row.object_type)?.push),
      lastSyncAt: row.last_sync_at,
      lastFullSyncAt: row.last_full_sync_at,
      lastError: row.last_error,
      pendingRecords: row.pending,
      openConflicts: row.conflicts,
    }
  })
}

/** The record's newest live version id, or null. */
const headVersionId = async (orgId: string, recordId: string) =>
  (
    await pool.query<{ id: string }>(
      `SELECT id FROM record_versions WHERE org_id = $1 AND record_id = $2 AND archived_at IS NULL
        ORDER BY version_seq DESC LIMIT 1`,
      [orgId, recordId],
    )
  ).rows[0]?.id ?? null

/** Conflicts of one record, only if the caller can read that record. */
const readableRecordConflicts = async (req: Request, orgId: string, recordId: string) => {
  const head = await headVersionId(orgId, recordId)
  if (!head) return null
  const read = await runScoped(req, getRecord(head))
  return read.ok ? { head: read.data, state: await recordSyncState(orgId, recordId) } : null
}

const conflictBody = (c: SyncConflict) => ({ ...c, createdAt: c.createdAt.toISOString() })

const resolve = async (req: Request, conflictId: string) => {
  const org = await resolveOrg(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  const body = (await req.json().catch(() => null)) as { keep?: unknown } | null
  const keep = body?.keep
  if (keep !== "local" && keep !== "remote") return json({ error: "KEEP_REQUIRED" }, 400)
  const [conflict] = (await listConflicts(org.orgId)).filter((c) => c.id === conflictId)
  if (!conflict) return json({ error: "NOT_FOUND" }, 404)
  const readable = await readableRecordConflicts(req, org.orgId, conflict.recordId)
  if (!readable) return json({ error: "NOT_FOUND" }, 404)
  if (keep === "local") {
    if (conflict.kind !== "field" || !conflict.fieldId)
      return json({ error: "CANNOT_KEEP_LOCAL" }, 400)
    // Through the ordinary write path: the member's own write access applies,
    // and the two-way guard queues the push like any other edit.
    const written = await runScoped(
      req,
      updateRecord(readable.head.id, Number(readable.head.version), {
        [conflict.fieldId]: conflict.localValue,
      }),
    )
    if (!written.ok) return json({ error: written.code }, written.status)
  }
  await resolveConflict(org.orgId, conflictId, keep, org.actor)
  return json({ ok: true })
}

/** A setup call: its MappingInvalid codes become 4xx answers. */
const setup = async (f: () => Promise<unknown>) => {
  try {
    return json(await f())
  } catch (e) {
    if (e instanceof MappingInvalid)
      return json(
        { error: e.code, detail: e.detail },
        e.code === "NOT_FOUND" || e.code === "NOT_SYNCED"
          ? 404
          : e.code === "PENDING_CHANGES" || e.code === "SYNC_RUNNING"
            ? 409
            : e.code === "FORBIDDEN"
              ? 403
              : 400,
      )
    throw e
  }
}

const mappingInput = async (req: Request): Promise<MappingInput> => {
  const body = (await req.json().catch(() => null)) as {
    conceptId?: unknown
    fieldMap?: unknown
    matchKey?: unknown
  } | null
  const fieldMap =
    body?.fieldMap && typeof body.fieldMap === "object"
      ? Object.fromEntries(
          Object.entries(body.fieldMap as Record<string, unknown>).filter(
            (e): e is [string, string] => typeof e[1] === "string",
          ),
        )
      : {}
  return {
    conceptId: typeof body?.conceptId === "string" ? body.conceptId : null,
    fieldMap,
    matchKey: typeof body?.matchKey === "string" ? body.matchKey : null,
  }
}

const pickChanges = (raw: unknown): PickChange[] => {
  if (!Array.isArray(raw)) throw new MappingInvalid("PICKS_REQUIRED")
  return raw.flatMap((p) => {
    const r = p as { externalId?: unknown; label?: unknown; state?: unknown }
    if (typeof r?.externalId !== "string") return []
    if (r.state !== "include" && r.state !== "exclude" && r.state !== "clear") return []
    return [
      {
        externalId: r.externalId,
        label: typeof r.label === "string" ? r.label : null,
        state: r.state,
      },
    ]
  })
}

export async function handleSyncRoute(req: Request, seg: ReadonlyArray<string>) {
  const m = req.method
  const [, , , what, id, action] = seg

  if (what === "records" && id && !action && m === "GET") {
    const org = await resolveOrg(req)
    if (!org.ok) return json({ error: org.code }, org.status)
    const readable = await readableRecordConflicts(req, org.orgId, id)
    if (!readable) return json({ error: "NOT_FOUND" }, 404)
    return json({ ...readable.state, conflicts: readable.state.conflicts.map(conflictBody) })
  }
  if (what === "conflicts" && id && action === "resolve" && m === "POST") return resolve(req, id)

  const resolved = await resolveOrg(req)
  if (!resolved.ok) return json({ error: resolved.code }, resolved.status)
  const caller: Caller = {
    ...resolved,
    admin: await canConfigure(resolved.orgId, resolved.actor, resolved.role),
  }

  if (what === "bindings" && !id && m === "GET")
    return json({ bindings: await listBindings(caller) })

  // One binding: its admin, or the member whose connection it is.
  if (what === "bindings" && id) {
    const binding = await bindingById(id)
    if (!binding || binding.orgId !== caller.orgId) return json({ error: "NOT_FOUND" }, 404)
    if (!caller.admin && (await bindingOwner(binding)) !== caller.actor) {
      const denied = await resolveAdmin(req) // logs the denial
      if (!denied.ok) return json({ error: denied.code }, denied.status)
    }
    return bindingRoute(req, seg, caller, binding)
  }
  if (what === "records" && id && action === "stop" && m === "POST")
    return setup(async () => {
      if (!caller.admin && !(await ownsEveryLink(caller, id))) throw new MappingInvalid("FORBIDDEN")
      return { bindings: await stopSyncingRecord(caller.orgId, id) }
    })

  const org = await resolveAdmin(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  if (what === "conflicts" && !id && m === "GET")
    return json({ conflicts: (await listConflicts(org.orgId)).map(conflictBody) })
  if (what === "jobs" && !id && m === "GET") {
    const jobs = await runSql((sql) =>
      listJobs(sql, { orgId: org.orgId, kindPrefix: SYNC_JOB_PREFIX, status: "dead", limit: 200 }),
    )
    return json({
      jobs: jobs.map((j) => ({
        id: j.id,
        kind: j.kind,
        payload: j.payload,
        attempts: j.attempts,
        lastError: j.lastError,
        finishedAt: j.finishedAt,
      })),
    })
  }
  if (what === "jobs" && id && action === "retry" && m === "POST") {
    const jobId = Number(id)
    if (!Number.isSafeInteger(jobId)) return json({ error: "NOT_FOUND" }, 404)
    const owned = await pool.query(
      `SELECT 1 FROM jobs WHERE id = $1 AND org_id = $2 AND kind LIKE $3`,
      [jobId, org.orgId, `${SYNC_JOB_PREFIX}%`],
    )
    if (owned.rowCount === 0) return json({ error: "NOT_FOUND" }, 404)
    return json({ ok: await runSql((sql) => requeueJob(sql, jobId)) })
  }
  return json({ error: "NOT_FOUND" }, 404)
}

/** Does the caller own the connection of every live link of this record? */
const ownsEveryLink = async (caller: Caller, recordId: string) => {
  const r = await pool.query<{ connector: string; connection_id: string }>(
    `SELECT b.connector, b.connection_id FROM integration_link l
       JOIN integration_binding b ON b.id = l.binding_id
      WHERE l.org_id = $1 AND l.record_id = $2 AND l.remote_deleted_at IS NULL`,
    [caller.orgId, recordId],
  )
  if (r.rows.length === 0) return false
  for (const row of r.rows)
    if (
      (await bindingOwner({ connector: row.connector, connectionId: row.connection_id })) !==
      caller.actor
    )
      return false
  return true
}

/** The routes of one binding, the caller already allowed on it. */
async function bindingRoute(
  req: Request,
  seg: ReadonlyArray<string>,
  caller: Caller,
  binding: Binding,
) {
  const m = req.method
  const action = seg[5]
  if (action === "enabled" && m === "PUT")
    return setup(async () => {
      const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null
      if (typeof body?.enabled !== "boolean") throw new MappingInvalid("ENABLED_REQUIRED")
      await setBindingEnabled(caller.orgId, binding.id, body.enabled)
      return { ok: true }
    })
  if (action === "mode" && m === "POST") {
    const body = (await req.json().catch(() => null)) as { mode?: unknown } | null
    if (body?.mode !== "one_way" && body?.mode !== "two_way")
      return json({ error: "MODE_REQUIRED" }, 400)
    if (body.mode === "two_way" && !pushableObject(binding))
      return json({ error: "TWO_WAY_UNSUPPORTED" }, 400)
    await setBindingMode(caller.orgId, binding.id, body.mode)
    return json({ ok: true })
  }
  if (action === "sync" && m === "POST") {
    if (!isLive(binding)) return json({ error: "NOT_ENABLED" }, 409)
    await enqueuePull(binding)
    return json({ ok: true, queued: true })
  }
  if (action === "mapping" && m === "GET") {
    const view = await mappingView(caller.orgId, binding.id)
    return view ? json(view) : json({ error: "NOT_FOUND" }, 404)
  }
  if (action === "mapping" && m === "PUT")
    return setup(async () => {
      const input = await mappingInput(req)
      // Pointing synced records at one of the org's concepts writes into it on
      // everyone's behalf — that's org configuration. A member keeps the default.
      if (input.conceptId !== null && !caller.admin) throw new MappingInvalid("FORBIDDEN")
      await saveMapping(caller.orgId, binding.id, input)
      return { ok: true }
    })
  if (action === "preview" && m === "POST")
    return setup(async () => ({
      rows: await previewMapping(caller.orgId, binding.id, await mappingInput(req)),
    }))
  if (action === "scope" && m === "GET") return setup(() => scopeView(caller.orgId, binding.id))
  if (action === "scope" && m === "PUT")
    return setup(async () => {
      const body = (await req.json().catch(() => null)) as { mode?: unknown } | null
      if (body?.mode !== "all" && body?.mode !== "selected")
        throw new MappingInvalid("MODE_REQUIRED")
      await setScopeMode(caller.orgId, binding.id, body.mode)
      return { ok: true }
    })
  if (action === "remote" && m === "GET")
    return setup(() => {
      const q = new URL(req.url).searchParams
      return browseRemote(caller.orgId, binding.id, {
        search: q.get("search"),
        page: q.get("page"),
      })
    })
  if (action === "picks" && m === "POST") {
    const next = seg[6] === "next"
    return setup(async () => {
      const body = (await req.json().catch(() => null)) as {
        picks?: unknown
        count?: unknown
      } | null
      if (next) return includeNext(caller.orgId, binding.id, Number(body?.count) || 25)
      return setPicks(caller.orgId, binding.id, pickChanges(body?.picks))
    })
  }
  return json({ error: "NOT_FOUND" }, 404)
}
