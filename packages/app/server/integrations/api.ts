import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import { listJobs, requeueJob } from "#engine"
import { pool } from "../db"
import { AppRuntime } from "../runtime"
import {
  type MappingInput,
  MappingInvalid,
  mappingView,
  saveMapping,
  setBindingEnabled,
} from "./mapping"
import { IntegrationRefused } from "./refused"
import { resetBinding, resetPreview } from "./reset"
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
import { type Binding, bindingById, connectorById, enqueuePull, isLive, RESET_JOB } from "./sync"
import {
  listConflicts,
  pushableObject,
  recordSyncState,
  resolveConflict,
  type SyncConflict,
  setBindingMode,
} from "./twoWay"

/**
 * The synced-object API behind the `…Sync…` RPCs (contract.ts), as plain async
 * functions of an already-authenticated caller. The RPC layer resolves the caller
 * and maps the refusals below onto `RpcError`; nothing here reads a request.
 *
 * Who may touch a binding: an admin, or the member whose connection it syncs
 * (each member's Google calendar is theirs to set up and enable).
 */

export interface SyncCaller {
  readonly orgId: string
  readonly actor: string
  /** May configure the org (`configure` on `org`). */
  readonly admin: boolean
}

/** Status of a setup refusal (`MappingInvalid`). */
export const mappingStatus = (code: string): number =>
  code === "NOT_FOUND" || code === "NOT_SYNCED"
    ? 404
    : code === "PENDING_CHANGES" || code === "SYNC_RUNNING" || code === "RESETTING"
      ? 409
      : code === "FORBIDDEN"
        ? 403
        : 400

export { IntegrationRefused }

const SYNC_JOB_PREFIX = "integration."

const runSql = <A>(f: (sql: PgClient.PgClient) => Effect.Effect<A, unknown>) =>
  AppRuntime.runPromise(Effect.flatMap(PgClient.PgClient, f))

const iso = (d: Date | string | null): string | null =>
  d === null ? null : d instanceof Date ? d.toISOString() : d

/** The member whose connection a binding syncs (a Google calendar is its owner's). */
const bindingOwner = async (b: { connector: string; connectionId: string }) => {
  const connector = connectorById(b.connector)
  const conn = connector ? await connector.connection(b.connectionId).catch(() => null) : null
  return connector && conn ? connector.ref(conn).userId : null
}

/** The binding, if the caller may set it up; NOT_FOUND / FORBIDDEN otherwise. */
export const ownBinding = async (caller: SyncCaller, bindingId: string): Promise<Binding> => {
  const binding = await bindingById(bindingId)
  if (!binding || binding.orgId !== caller.orgId) throw new IntegrationRefused("NOT_FOUND", 404)
  if (!caller.admin && (await bindingOwner(binding)) !== caller.actor)
    throw new IntegrationRefused("FORBIDDEN", 403)
  return binding
}

/** Admins see every binding of the org; anyone else only their own connections'. */
export const listBindings = async (caller: SyncCaller) => {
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
    resetting: boolean
  }>(
    `SELECT b.id, b.connector, b.connection_id, b.enabled, b.object_type, b.concept_id, b.mode,
            b.last_sync_at,
            b.last_full_sync_at, b.last_error, c.name AS concept_name,
            (SELECT count(DISTINCT p.link_id)::int FROM integration_pending_change p
               JOIN integration_link l ON l.id = p.link_id WHERE l.binding_id = b.id) AS pending,
            (SELECT count(*)::int FROM integration_conflict x
               JOIN integration_link l ON l.id = x.link_id
              WHERE l.binding_id = b.id AND x.resolved_at IS NULL) AS conflicts,
            EXISTS (SELECT 1 FROM jobs j WHERE j.kind = $2 AND j.status IN ('pending', 'running')
                      AND j.payload->>'bindingId' = b.id::text) AS resetting
       FROM integration_binding b
       LEFT JOIN concepts c ON c.id::text = b.concept_id AND c.org_id = b.org_id
      WHERE b.org_id = $1
      ORDER BY b.connector, b.object_type, b.created_at`,
    [caller.orgId, RESET_JOB],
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
      resetting: row.resetting,
      mine,
      ownerName: owner ? (names.get(owner) ?? null) : null,
      conceptId: row.concept_id,
      conceptName: row.concept_name,
      mode: row.mode,
      canTwoWay: Boolean(connector?.sync?.objects.find((o) => o.type === row.object_type)?.push),
      lastSyncAt: iso(row.last_sync_at),
      lastFullSyncAt: iso(row.last_full_sync_at),
      lastError: row.last_error,
      pendingRecords: row.pending,
      openConflicts: row.conflicts,
    }
  })
}

export const setEnabled = async (caller: SyncCaller, bindingId: string, enabled: boolean) => {
  const b = await ownBinding(caller, bindingId)
  await setBindingEnabled(caller.orgId, b.id, enabled)
}

export const setMode = async (
  caller: SyncCaller,
  bindingId: string,
  mode: "one_way" | "two_way",
) => {
  const b = await ownBinding(caller, bindingId)
  if (mode === "two_way" && !pushableObject(b))
    throw new IntegrationRefused("TWO_WAY_UNSUPPORTED", 400)
  await setBindingMode(caller.orgId, b.id, mode)
}

export const syncNow = async (caller: SyncCaller, bindingId: string) => {
  const b = await ownBinding(caller, bindingId)
  if (!isLive(b)) throw new IntegrationRefused("NOT_ENABLED", 409)
  await enqueuePull(b)
}

export const previewReset = async (caller: SyncCaller, bindingId: string) =>
  resetPreview(caller.orgId, (await ownBinding(caller, bindingId)).id)

export const reset = async (caller: SyncCaller, bindingId: string) =>
  resetBinding(caller.orgId, (await ownBinding(caller, bindingId)).id, caller.actor)

export const getMapping = async (caller: SyncCaller, bindingId: string) => {
  const view = await mappingView(caller.orgId, (await ownBinding(caller, bindingId)).id)
  if (!view) throw new IntegrationRefused("NOT_FOUND", 404)
  return view
}

export const putMapping = async (caller: SyncCaller, bindingId: string, input: MappingInput) => {
  const b = await ownBinding(caller, bindingId)
  // Pointing synced records at one of the org's concepts writes into it on
  // everyone's behalf — that's org configuration. A member keeps the default.
  if (input.conceptId !== null && !caller.admin) throw new MappingInvalid("FORBIDDEN")
  await saveMapping(caller.orgId, b.id, input)
}

export const preview = async (caller: SyncCaller, bindingId: string, input: MappingInput) =>
  previewMapping(caller.orgId, (await ownBinding(caller, bindingId)).id, input)

export const getScope = async (caller: SyncCaller, bindingId: string) =>
  scopeView(caller.orgId, (await ownBinding(caller, bindingId)).id)

export const putScopeMode = async (
  caller: SyncCaller,
  bindingId: string,
  mode: "all" | "selected" | "newest",
  limit: number | null = null,
) => setScopeMode(caller.orgId, (await ownBinding(caller, bindingId)).id, mode, limit)

export const browse = async (
  caller: SyncCaller,
  bindingId: string,
  q: { readonly search: string | null; readonly page: string | null },
) => browseRemote(caller.orgId, (await ownBinding(caller, bindingId)).id, q)

export const pick = async (
  caller: SyncCaller,
  bindingId: string,
  picks: ReadonlyArray<PickChange>,
) => setPicks(caller.orgId, (await ownBinding(caller, bindingId)).id, picks)

export const pickNext = async (caller: SyncCaller, bindingId: string, count: number) =>
  includeNext(caller.orgId, (await ownBinding(caller, bindingId)).id, count)

/** Does the caller own the connection of every live link of this record? */
const ownsEveryLink = async (caller: SyncCaller, recordId: string) => {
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

export const stopRecord = async (caller: SyncCaller, recordId: string) => {
  if (!caller.admin && !(await ownsEveryLink(caller, recordId)))
    throw new IntegrationRefused("FORBIDDEN", 403)
  return { bindings: await stopSyncingRecord(caller.orgId, recordId) }
}

/** A conflict as it goes on the wire. */
export const conflictWire = (c: SyncConflict) => ({ ...c, createdAt: c.createdAt.toISOString() })

export const conflicts = async (orgId: string) => (await listConflicts(orgId)).map(conflictWire)

/** One open conflict of the org, or null. */
export const conflictById = async (orgId: string, id: string) =>
  (await listConflicts(orgId)).find((c) => c.id === id) ?? null

/** Mark a conflict settled (a "local" keep has already re-applied the value). */
export const settleConflict = async (
  caller: SyncCaller,
  id: string,
  keep: "local" | "remote",
): Promise<void> => {
  if (!(await resolveConflict(caller.orgId, id, keep, caller.actor)))
    throw new IntegrationRefused("NOT_FOUND", 404)
}

/** One record's pending pushes, open conflicts and sources — the caller may read it. */
export const recordState = async (orgId: string, recordId: string) => {
  const state = await recordSyncState(orgId, recordId)
  return { ...state, conflicts: state.conflicts.map(conflictWire) }
}

/** The record's newest live version id, or null. */
export const headVersionId = async (orgId: string, recordId: string) =>
  (
    await pool.query<{ id: string }>(
      `SELECT id FROM record_versions WHERE org_id = $1 AND record_id = $2 AND archived_at IS NULL
        ORDER BY version_seq DESC LIMIT 1`,
      [orgId, recordId],
    )
  ).rows[0]?.id ?? null

/** Dead sync jobs of the org. */
export const failedJobs = async (orgId: string) =>
  (
    await runSql((sql) =>
      listJobs(sql, { orgId, kindPrefix: SYNC_JOB_PREFIX, status: "dead", limit: 200 }),
    )
  ).map((j) => ({
    id: j.id,
    kind: j.kind,
    payload: j.payload,
    attempts: j.attempts,
    lastError: j.lastError,
    finishedAt: iso(j.finishedAt as Date | string | null),
  }))

export const retryJob = async (orgId: string, jobId: number) => {
  if (!Number.isSafeInteger(jobId)) throw new IntegrationRefused("NOT_FOUND", 404)
  const owned = await pool.query(
    `SELECT 1 FROM jobs WHERE id = $1 AND org_id = $2 AND kind LIKE $3`,
    [jobId, orgId, `${SYNC_JOB_PREFIX}%`],
  )
  if (owned.rowCount === 0) throw new IntegrationRefused("NOT_FOUND", 404)
  await runSql((sql) => requeueJob(sql, jobId))
}
