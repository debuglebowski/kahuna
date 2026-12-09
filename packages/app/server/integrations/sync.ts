import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import { enqueueJob, type Job, JobFatal, JobRetry, RecordService } from "#engine"
import { pool } from "../db"
import { AppRuntime, runEngineOrThrow, systemScope } from "../runtime"
import type {
  AnyConnector,
  AnySyncObject,
  ConnectionRef,
  ExternalRecord,
  WebhookResult,
} from "./connector"
import { logConnectorError, publicConnectorError, statusOf } from "./errors"
import { provisionConcept } from "./records"

/**
 * The generic sync machinery: everything between a connector's `pull` /
 * `fetchOne` and the records it mirrors into.
 *
 *   binding  (connector, connection, object type) → concept + field ids + cursor
 *   link     (binding, external id) → record lineage + the last agreed values
 *
 * Work runs as jobs on the durable queue, never inline in a request:
 *   integration.pull   {bindingId}               one waiting per binding (dedupe)
 *   integration.fetch  {bindingId, externalId}   one waiting per object (dedupe)
 * A webhook only enqueues fetches; the reconcile tick enqueues pulls. A pull
 * persists its position after every page, so a crash or timeout resumes where it
 * stopped instead of starting over.
 *
 * Synced writes go straight to the engine (`RecordService`), attributed to the
 * member who connected (see `scopeFor`) — never through the use-case guards,
 * which is what locks managed fields against everyone else.
 */

export const PULL_JOB = "integration.pull"
export const FETCH_JOB = "integration.fetch"
export const RESET_JOB = "integration.reset"

const DEFAULT_RECONCILE_MS = 15 * 60_000
const DEFAULT_FULL_MS = 24 * 3_600_000
/** A pull stops paging after this long and continues as a fresh attempt, so it
 *  never runs into the job lease. Progress is saved per page. */
const PULL_TIME_BUDGET_MS = 4 * 60_000
const PULL_MAX_ATTEMPTS = 50

// ── registry ──────────────────────────────────────────────────────────────────

const registry = new Map<string, AnyConnector>()
/** `${connector}/${objectType}` → the keys that identify an object's record. */
const adoptionKeys = new Map<string, { externalIdKey: string; adoptByKey?: string }>()

/** Register a connector (at its module load). Validates the sync specs once. */
export const registerConnector = (connector: AnyConnector): void => {
  const existing = registry.get(connector.id)
  if (existing && existing !== connector)
    throw new Error(`connector "${connector.id}" registered twice`)
  for (const object of connector.sync?.objects ?? []) {
    const idField = object.concept.fields.find((f) => f.key === object.externalIdKey)
    if (!idField) {
      throw new Error(
        `${connector.id}/${object.type}: externalIdKey "${object.externalIdKey}" is not a concept field`,
      )
    }
    if (!object.concept.managedBy) {
      throw new Error(`${connector.id}/${object.type}: a synced concept must set managedBy`)
    }
  }
  registry.set(connector.id, connector)
  for (const object of connector.sync?.objects ?? [])
    adoptionKeys.set(`${connector.id}/${object.type}`, {
      externalIdKey: object.externalIdKey,
      adoptByKey: object.adoptByKey,
    })
}

export const connectorById = (id: string): AnyConnector | undefined => registry.get(id)
export const allConnectors = (): ReadonlyArray<AnyConnector> => [...registry.values()]

export class SyncFatal extends Error {}

export const objectOf = (connector: AnyConnector, type: string): AnySyncObject => {
  const object = connector.sync?.objects.find((o) => o.type === type)
  if (!object) throw new SyncFatal(`${connector.id} has no sync object "${type}"`)
  return object
}

/**
 * Synced writes run on no session, attributed to the member who connected (so
 * the activity feed and automations see a person, as they always have) and
 * stamped `via` the connector, so the log tells a sync from that person's own
 * edit. Exempt from the access model on purpose — see the note on `systemScope`.
 */
export const scopeFor = (ref: ConnectionRef, connector: string) =>
  systemScope(ref.orgId, ref.userId, connector)

// ── bindings ──────────────────────────────────────────────────────────────────

export type ScopeMode = "all" | "selected" | "newest"

/** The most a "newest" scope keeps in sync. */
export const MAX_NEWEST = 1000

export interface Binding {
  readonly id: string
  readonly orgId: string
  readonly connector: string
  readonly connectionId: string
  readonly objectType: string
  readonly conceptId: string | null
  readonly fieldMap: Record<string, string>
  /** Source key matching existing records of a member's concept (see mapping.ts). */
  readonly matchKey: string | null
  readonly mode: "one_way" | "two_way"
  /** "all" = every remote object but excluded picks; "selected" = included picks
   *  only; "newest" = the `scopeLimit` most recently updated, but excluded picks. */
  readonly scopeMode: ScopeMode
  /** "newest": how many. */
  readonly scopeLimit: number | null
  /** "newest": the external ids in that top N, as of the last pull's start. */
  readonly scopeIds: ReadonlyArray<string> | null
  /** Off until a member enables it: no pulls, fetches or pushes. */
  readonly enabled: boolean
  readonly cursor: PullCursor | null
  readonly lastSyncAt: Date | null
  readonly lastFullSyncAt: Date | null
  readonly lastError: string | null
}

/** Persisted pull position. `run` is set while a pull is mid-way. */
interface PullCursor {
  readonly since?: unknown
  readonly run?: {
    readonly since: unknown | null
    readonly page: unknown | null
    readonly startedAt: string
    readonly full: boolean
    readonly seen: number
  }
}

interface BindingRow {
  id: string
  org_id: string
  connector: string
  connection_id: string
  object_type: string
  concept_id: string | null
  field_map: Record<string, string>
  match_key: string | null
  mode: "one_way" | "two_way"
  scope_mode: ScopeMode
  scope_limit: number | null
  scope_ids: string[] | null
  enabled: boolean
  cursor: PullCursor | null
  last_sync_at: Date | null
  last_full_sync_at: Date | null
  last_error: string | null
}

const toBinding = (r: BindingRow): Binding => ({
  id: r.id,
  orgId: r.org_id,
  connector: r.connector,
  connectionId: r.connection_id,
  objectType: r.object_type,
  conceptId: r.concept_id,
  fieldMap: r.field_map ?? {},
  matchKey: r.match_key ?? null,
  mode: r.mode,
  scopeMode: r.scope_mode ?? "all",
  scopeLimit: r.scope_limit ?? null,
  scopeIds: r.scope_ids ?? null,
  enabled: r.enabled ?? false,
  cursor: r.cursor,
  lastSyncAt: r.last_sync_at,
  lastFullSyncAt: r.last_full_sync_at,
  lastError: r.last_error,
})

export const bindingById = async (id: string): Promise<Binding | null> => {
  const r = await pool.query<BindingRow>(`SELECT * FROM integration_binding WHERE id = $1`, [id])
  return r.rows[0] ? toBinding(r.rows[0]) : null
}

export const bindingsForConnection = async (
  connectorId: string,
  connectionId: string,
): Promise<ReadonlyArray<Binding>> => {
  const r = await pool.query<BindingRow>(
    `SELECT * FROM integration_binding WHERE connector = $1 AND connection_id = $2 ORDER BY object_type`,
    [connectorId, connectionId],
  )
  return r.rows.map(toBinding)
}

/** The live concept's owner (`managed_by`), or undefined when it is gone. */
const liveConceptOwner = async (
  orgId: string,
  conceptId: string,
): Promise<string | null | undefined> => {
  const r = await pool.query<{ managed_by: string | null }>(
    `SELECT managed_by FROM concepts WHERE id::text = $1 AND org_id = $2 AND archived_at IS NULL`,
    [conceptId, orgId],
  )
  return r.rows[0] ? r.rows[0].managed_by : undefined
}

/**
 * Is this binding mapped into a member's OWN concept (not the one the connector
 * provisions)? Then the concept and its records belong to the member: only the
 * mapped fields sync, and a remote deletion unlinks rather than archives.
 */
export const isMemberConcept = async (binding: Binding): Promise<boolean> => {
  if (!binding.conceptId) return false
  const owner = await liveConceptOwner(binding.orgId, binding.conceptId)
  return owner !== undefined && owner !== binding.connector
}

/**
 * The binding for one object of one connection, created on first use, with its
 * concept provisioned. Re-provisions (idempotently — adds only what's missing)
 * when the spec gained a field or the concept was deleted. A binding mapped into
 * a member's own concept is left exactly as mapped (partial on purpose); if that
 * concept is deleted it falls back to the provisioned one.
 */
export const ensureBinding = async (
  connector: AnyConnector,
  conn: unknown,
  object: AnySyncObject,
): Promise<Binding> => {
  const ref = connector.ref(conn)
  const inserted = await pool.query<BindingRow>(
    `INSERT INTO integration_binding (org_id, connector, connection_id, object_type)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (connector, connection_id, object_type) DO UPDATE SET org_id = EXCLUDED.org_id
     RETURNING *`,
    [ref.orgId, connector.id, ref.id, object.type],
  )
  const binding = toBinding(inserted.rows[0] as BindingRow)
  // Never enabled nor mapped: stays target-less — connecting provisions nothing.
  if (!binding.enabled && !binding.conceptId) return binding
  const owner = binding.conceptId ? await liveConceptOwner(ref.orgId, binding.conceptId) : undefined
  if (owner !== undefined && owner !== connector.id) return binding
  const complete = object.concept.fields.every((f) => binding.fieldMap[f.key])
  if (owner !== undefined && complete) return binding
  return provisionBinding(binding, connector, conn, object)
}

/** Point a binding at the connector's own (provisioned) concept, every field mapped. */
export const provisionBinding = async (
  binding: Binding,
  connector: AnyConnector,
  conn: unknown,
  object: AnySyncObject,
): Promise<Binding> => {
  const ref = connector.ref(conn)
  const provisioned = await provisionConcept(scopeFor(ref, connector.id), object.concept)
  const updated = await pool.query<BindingRow>(
    `UPDATE integration_binding SET concept_id = $2, field_map = $3, match_key = NULL,
            updated_at = now()
     WHERE id = $1 RETURNING *`,
    [binding.id, provisioned.conceptId, JSON.stringify(provisioned.fieldMap)],
  )
  return toBinding(updated.rows[0] as BindingRow)
}

// ── applying remote state ─────────────────────────────────────────────────────

/** Comparable form of a field value: dates and absent/empty collapse consistently. */
export const norm = (v: unknown): unknown => {
  if (v === undefined || v === "") return null
  if (v instanceof Date) return v.toISOString()
  return v
}
export const same = (a: unknown, b: unknown) => JSON.stringify(norm(a)) === JSON.stringify(norm(b))

/** `values` (by spec key) → field-id keyed state. `undefined` = not provided. */
export const toFieldState = (binding: Binding, ext: ExternalRecord): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(ext.values)) {
    const fieldId = binding.fieldMap[key]
    if (!fieldId || value === undefined) continue
    out[fieldId] = norm(value)
  }
  return out
}

interface LinkRow {
  id: string
  record_id: string
  external_id: string | null
  base_state: Record<string, unknown>
  remote_deleted_at: Date | null
}

interface HeadRow {
  id: string
  version: number
  version_status: string
  versioning_enabled: boolean
  state: Record<string, unknown>
  record_archived_at: Date | null
}

/** The record's newest live version (open draft, else head), and whether the
 *  lineage is archived. */
export const headOfRecord = async (orgId: string, recordId: string): Promise<HeadRow | null> => {
  const r = await pool.query<HeadRow>(
    `SELECT v.id, v.version, v.version_status, c.versioning_enabled, v.state,
            rec.archived_at AS record_archived_at
       FROM record_versions v
       JOIN records rec ON rec.id = v.record_id AND rec.org_id = v.org_id
       JOIN concepts c ON c.id = v.concept_id AND c.org_id = v.org_id
      WHERE v.org_id = $1 AND v.record_id = $2 AND v.archived_at IS NULL
      ORDER BY v.version_seq DESC LIMIT 1`,
    [orgId, recordId],
  )
  return r.rows[0] ?? null
}

/**
 * A record of the binding's concept that already IS this remote object but isn't
 * linked yet — what every pre-link connector wrote. Matched on the external-id
 * field, else on the object's `adoptByKey`. Adopted rather than duplicated.
 */
const unlinkedRecordFor = async (binding: Binding, ext: ExternalRecord) => {
  if (!binding.conceptId) return null
  const keys = adoptionKeysOf(binding)
  const candidates: Array<[fieldId: string | undefined, value: unknown, loose: boolean]> = [
    [binding.fieldMap[keys.externalIdKey], ext.externalId, false],
    ...(keys.adoptByKey
      ? [
          [binding.fieldMap[keys.adoptByKey], ext.values[keys.adoptByKey], false] as [
            string,
            unknown,
            boolean,
          ],
        ]
      : []),
    // A member's match key (a domain, an email) is compared case-insensitively.
    ...(binding.matchKey
      ? [
          [binding.fieldMap[binding.matchKey], ext.values[binding.matchKey], true] as [
            string,
            unknown,
            boolean,
          ],
        ]
      : []),
  ]
  for (const [fieldId, value, loose] of candidates) {
    if (!fieldId || typeof value !== "string" || value.trim() === "") continue
    const r = await pool.query<{ record_id: string }>(
      `SELECT v.record_id FROM record_versions v
         JOIN records rec ON rec.id = v.record_id
        WHERE ${loose ? "rec.archived_at IS NULL AND" : ""} v.org_id = $1 AND v.concept_id::text = $2 AND v.archived_at IS NULL
          AND ${loose ? "lower(trim(v.state->>$3)) = lower(trim($4))" : "v.state->>$3 = $4"}
          AND NOT EXISTS (SELECT 1 FROM integration_link l
                          WHERE l.binding_id = $5 AND l.record_id = v.record_id)
        ORDER BY v.version_seq DESC LIMIT 1`,
      [binding.orgId, binding.conceptId, fieldId, value, binding.id],
    )
    if (r.rows[0]) return r.rows[0].record_id
  }
  return null
}

const adoptionKeysOf = (binding: Binding) =>
  adoptionKeys.get(`${binding.connector}/${binding.objectType}`) ?? { externalIdKey: "" }

const isVersionConflict = (e: unknown) =>
  String((e as { _tag?: unknown })?._tag ?? (e as Error)?.message ?? "").includes("VersionConflict")

/** Field ids with a local edit not yet pushed (two-way). */
const pendingFieldIds = async (linkId: string): Promise<Set<string>> => {
  const r = await pool.query<{ field_id: string }>(
    `SELECT DISTINCT field_id FROM integration_pending_change
      WHERE link_id = $1 AND field_id IS NOT NULL`,
    [linkId],
  )
  return new Set(r.rows.map((row) => row.field_id))
}

/**
 * Bring one record in line with the remote object: create it (or adopt an
 * existing unlinked one), update only the fields that differ, restore it if a
 * remote delete had archived it. Then record what we agreed on as the link's base.
 */
export const applyRemote = async (
  binding: Binding,
  ref: ConnectionRef,
  ext: ExternalRecord,
): Promise<"created" | "updated" | "unchanged"> => {
  if (!binding.conceptId) throw new SyncFatal(`binding ${binding.id} has no concept`)
  const conceptId = binding.conceptId
  const scope = scopeFor(ref, binding.connector)
  const incoming = toFieldState(binding, ext)
  const idFieldId = binding.fieldMap[adoptionKeysOf(binding).externalIdKey]
  if (idFieldId) incoming[idFieldId] = ext.externalId

  for (let attempt = 0; ; attempt++) {
    const linkRow = (
      await pool.query<LinkRow>(
        `SELECT id, record_id, external_id, base_state, remote_deleted_at FROM integration_link
          WHERE binding_id = $1 AND external_id = $2`,
        [binding.id, ext.externalId],
      )
    ).rows[0]
    let recordId = linkRow?.record_id ?? (await unlinkedRecordFor(binding, ext))
    let outcome: "created" | "updated" | "unchanged" = "unchanged"
    // Two-way: a field with a local edit still waiting to be pushed keeps the
    // local value AND its old base — the push compares remote against that base
    // to tell "only we changed it" from a conflict.
    const pending = linkRow ? await pendingFieldIds(linkRow.id) : new Set<string>()
    const base: Record<string, unknown> = { ...incoming }
    for (const fieldId of pending) {
      if (linkRow && fieldId in linkRow.base_state) base[fieldId] = linkRow.base_state[fieldId]
      else delete base[fieldId]
    }
    try {
      const head = recordId ? await headOfRecord(binding.orgId, recordId) : null
      if (!head) {
        const created = await runEngineOrThrow(
          scope,
          Effect.flatMap(RecordService, (r) => r.create({ conceptId, fields: incoming })),
        )
        recordId = created.recordId
        outcome = "created"
      } else {
        // A connector never rewrites a PUBLISHED version (see records.ts).
        if (head.versioning_enabled && head.version_status !== "draft") {
          throw new SyncFatal(
            `refusing to sync into published version ${head.id}: open a draft on this record first`,
          )
        }
        if (head.record_archived_at && recordId) {
          const lineage = recordId
          await runEngineOrThrow(
            scope,
            Effect.flatMap(RecordService, (r) => r.restoreRecord({ recordId: lineage })),
          )
        }
        const patch: Record<string, unknown> = {}
        for (const [fieldId, value] of Object.entries(incoming)) {
          if (pending.has(fieldId)) continue
          if (!same(head.state?.[fieldId], value)) patch[fieldId] = value
        }
        if (Object.keys(patch).length > 0) {
          await runEngineOrThrow(
            scope,
            Effect.flatMap(RecordService, (r) =>
              r.update({ recordVersionId: head.id, expectedVersion: Number(head.version), patch }),
            ),
          )
          outcome = "updated"
        }
      }
    } catch (e) {
      // A concurrent writer (a fetch racing a pull) moved the version: re-read.
      if (attempt < 3 && isVersionConflict(e)) continue
      throw e
    }
    await pool.query(
      `INSERT INTO integration_link
         (binding_id, org_id, external_id, record_id, base_state, external_updated_at, seen_at,
        created_record)
       VALUES ($1, $2, $3, $4, $5, $6, now(), $7)
       ON CONFLICT (binding_id, external_id) DO UPDATE SET
         record_id = EXCLUDED.record_id, base_state = EXCLUDED.base_state,
         -- A fresh record (the old one was purged locally) is ours; an adopted
         -- one inherits nothing — the link keeps what it knew.
         created_record = CASE WHEN EXCLUDED.record_id = integration_link.record_id
                               THEN integration_link.created_record OR EXCLUDED.created_record
                               ELSE EXCLUDED.created_record END,
         external_updated_at = EXCLUDED.external_updated_at, seen_at = now(),
         remote_deleted_at = NULL, updated_at = now()`,
      [
        binding.id,
        binding.orgId,
        ext.externalId,
        recordId,
        JSON.stringify(base),
        ext.updatedAt ?? null,
        outcome === "created",
      ],
    )
    return outcome
  }
}

/** The remote object is gone: archive (never purge) its record — unless another
 *  live link still holds it. True when it archived. */
export const applyRemoteDeletion = async (
  binding: Binding,
  ref: ConnectionRef,
  externalId: string,
): Promise<boolean> => {
  const link = (
    await pool.query<LinkRow>(
      `SELECT id, record_id, external_id, base_state, remote_deleted_at FROM integration_link
        WHERE binding_id = $1 AND external_id = $2`,
      [binding.id, externalId],
    )
  ).rows[0]
  if (!link || link.remote_deleted_at) return false
  const recordId = link.record_id
  // Another live link still holds the record (one meeting in two members'
  // calendars → one record, adopted by both bindings): it stays until the last
  // source lets go.
  const shared = await pool.query(
    `SELECT 1 FROM integration_link
      WHERE record_id = $1 AND id <> $2 AND remote_deleted_at IS NULL LIMIT 1`,
    [recordId, link.id],
  )
  // A member's own concept: their record outlives the remote — unlink, keep it.
  const archive = shared.rowCount === 0 && !(await isMemberConcept(binding))
  if (archive)
    await runEngineOrThrow(
      scopeFor(ref, binding.connector),
      Effect.flatMap(RecordService, (r) => r.archiveRecord({ recordId })).pipe(
        // Already gone locally (purged): the link is all that's left to settle.
        Effect.catchTag("RecordNotFound", () => Effect.void),
      ),
    )
  await pool.query(
    `UPDATE integration_link SET remote_deleted_at = now(), updated_at = now() WHERE id = $1`,
    [link.id],
  )
  return archive
}

// ── pull / fetch ──────────────────────────────────────────────────────────────

export const loadContext = async (bindingId: string) => {
  const binding = await bindingById(bindingId)
  if (!binding) throw new SyncFatal(`binding ${bindingId} no longer exists`)
  const connector = connectorById(binding.connector)
  if (!connector) throw new SyncFatal(`connector ${binding.connector} is not registered`)
  const object = objectOf(connector, binding.objectType)
  const conn = await connector.connection(binding.connectionId)
  if (!conn) throw new SyncFatal(`${binding.connector} connection ${binding.connectionId} is gone`)
  // Re-provision if the concept vanished or the spec grew since.
  const ready = await ensureBinding(connector, conn, object)
  return { binding: ready, connector, object, conn, ref: connector.ref(conn) }
}

const saveCursor = (bindingId: string, cursor: PullCursor) =>
  pool.query(`UPDATE integration_binding SET cursor = $2, updated_at = now() WHERE id = $1`, [
    bindingId,
    JSON.stringify(cursor),
  ])

export const setBindingError = (bindingId: string, error: string | null) =>
  pool.query(`UPDATE integration_binding SET last_error = $2, updated_at = now() WHERE id = $1`, [
    bindingId,
    error,
  ])

export interface PullResult {
  readonly done: boolean
  readonly applied: number
  readonly failed: number
  readonly archived: number
}

/**
 * Run (or resume) one binding's pull. Full when there is no cursor yet or the
 * last full snapshot is older than the connector's `fullEveryMs`; a complete
 * full run then archives every linked record it didn't see.
 */
export const runPull = async (
  bindingId: string,
  budgetMs = PULL_TIME_BUDGET_MS,
): Promise<PullResult> => {
  const ctx = await loadContext(bindingId)
  const { connector, object, conn, ref } = ctx
  // Turned off since it was queued: nothing to do.
  if (!isLive(ctx.binding)) return { done: true, applied: 0, failed: 0, archived: 0 }
  // A fresh run: roll the "newest" set forward first (a resumed run keeps its own).
  const binding = ctx.binding.cursor?.run
    ? ctx.binding
    : await refreshNewest(ctx.binding, object, conn)
  const fullEveryMs = connector.sync?.fullEveryMs ?? DEFAULT_FULL_MS
  const cursor: PullCursor = binding.cursor ?? {}
  const due =
    cursor.since === undefined ||
    cursor.since === null ||
    !binding.lastFullSyncAt ||
    Date.now() - binding.lastFullSyncAt.getTime() >= fullEveryMs
  // DB time, not app time: the sweep compares it against `seen_at = now()`.
  const dbNow = async () =>
    (await pool.query<{ now: Date }>(`SELECT now()`)).rows[0]?.now.toISOString() ?? ""
  let run = cursor.run ?? {
    since: due ? null : cursor.since,
    page: null,
    startedAt: await dbNow(),
    full: due,
    seen: 0,
  }
  const started = Date.now()
  let applied = 0
  let failed = 0
  let firstError: string | null = null

  for (;;) {
    const page = await object.pull(conn, { since: run.since, page: run.page })
    const wanted = await inScope(
      binding,
      page.records.map((r) => r.externalId),
    )
    for (const ext of page.records) {
      try {
        // Outside the binding's Records scope: never created, and let go if linked
        // — or, out of a "newest" top N, kept as it is.
        if (!wanted.has(ext.externalId)) {
          if (binding.scopeMode === "newest") await freeze(binding, ext.externalId)
          else await applyRemoteDeletion(binding, ref, ext.externalId)
          continue
        }
        await applyRemote(binding, ref, ext)
        applied++
      } catch (e) {
        // One bad record must not stall the binding; the next pull retries it.
        failed++
        firstError ??= `${ext.externalId}: ${publicConnectorError(e)}`
        logConnectorError(connector.id, `apply ${object.type} ${ext.externalId}`, e)
      }
    }
    for (const id of page.deletedIds ?? []) await applyRemoteDeletion(binding, ref, id)
    run = { ...run, page: page.nextPage, seen: run.seen + page.records.length }

    if (page.nextPage === null) {
      const sweep =
        run.full && object.deletions !== "feed"
          ? await sweepUnseen(binding, ref, run.startedAt, run.seen)
          : { archived: 0, warning: null }
      const problems = [
        sweep.warning,
        firstError ? `${failed} record(s) failed — ${firstError}` : null,
      ].filter(Boolean)
      const nextSince = page.nextSince === undefined ? run.since : page.nextSince
      await saveCursor(binding.id, { since: nextSince ?? null })
      await pool.query(
        `UPDATE integration_binding SET last_sync_at = now(),
           last_full_sync_at = CASE WHEN $2 THEN now() ELSE last_full_sync_at END,
           last_error = $3, updated_at = now()
         WHERE id = $1`,
        [binding.id, run.full, problems.length > 0 ? problems.join("; ") : null],
      )
      return { done: true, applied, failed, archived: sweep.archived }
    }
    await saveCursor(binding.id, { since: cursor.since, run })
    if (Date.now() - started >= budgetMs) return { done: false, applied, failed, archived: 0 }
  }
}

/**
 * After a complete full snapshot: every live link the snapshot didn't contain was
 * deleted upstream. Guarded — an EMPTY snapshot over existing links is treated as
 * a provider/permission glitch, not "everything was deleted".
 */
const sweepUnseen = async (
  binding: Binding,
  ref: ConnectionRef,
  runStartedAt: string,
  seen: number,
): Promise<{ readonly archived: number; readonly warning: string | null }> => {
  const stale = await pool.query<{ external_id: string }>(
    `SELECT external_id FROM integration_link
      WHERE binding_id = $1 AND seen_at < $2 AND remote_deleted_at IS NULL
        AND external_id IS NOT NULL`,
    [binding.id, runStartedAt],
  )
  if (stale.rows.length === 0) return { archived: 0, warning: null }
  if (seen === 0) {
    return {
      archived: 0,
      warning: `full sync returned nothing while ${stale.rows.length} record(s) are linked — not archiving`,
    }
  }
  let archived = 0
  for (const { external_id } of stale.rows) {
    if (await applyRemoteDeletion(binding, ref, external_id)) archived++
  }
  return { archived, warning: null }
}

/** Re-read one object and apply it (null from the provider = deleted). */
export const runFetch = async (bindingId: string, externalId: string): Promise<void> => {
  const { binding, object, conn, ref } = await loadContext(bindingId)
  if (!isLive(binding)) return
  const ext = await object.fetchOne(conn, externalId)
  if (ext && (await inScope(binding, [externalId])).has(externalId))
    await applyRemote(binding, ref, ext)
  else if (ext && binding.scopeMode === "newest") await freeze(binding, externalId)
  else await applyRemoteDeletion(binding, ref, externalId)
}

/**
 * Which of `externalIds` the binding syncs, per its Records scope: in "all",
 * everything not excluded; in "selected", only what was included.
 */
export const inScope = async (
  binding: Binding,
  externalIds: ReadonlyArray<string>,
): Promise<Set<string>> => {
  if (externalIds.length === 0) return new Set()
  const picks = await pool.query<{ external_id: string; included: boolean }>(
    `SELECT external_id, included FROM integration_pick
      WHERE binding_id = $1 AND external_id = ANY($2::text[])`,
    [binding.id, externalIds],
  )
  const pick = new Map(picks.rows.map((r) => [r.external_id, r.included]))
  const newest = new Set(binding.scopeIds ?? [])
  return new Set(
    externalIds.filter((id) =>
      binding.scopeMode === "selected"
        ? pick.get(id) === true
        : binding.scopeMode === "newest"
          ? newest.has(id) && pick.get(id) !== false
          : pick.get(id) !== false,
    ),
  )
}

/**
 * "newest": the `scopeLimit` most recently updated remote objects that aren't
 * excluded, read from the connector's newest-first list and saved on the
 * binding. Recomputed as each pull starts, so the set rolls forward.
 */
export const refreshNewest = async (
  binding: Binding,
  object: AnySyncObject,
  conn: unknown,
): Promise<Binding> => {
  if (binding.scopeMode !== "newest") return binding
  if (!object.browse) throw new SyncFatal(`${binding.objectType} can't list its records`)
  const want = Math.max(0, Math.min(MAX_NEWEST, binding.scopeLimit ?? 0))
  const excluded = new Set(
    (
      await pool.query<{ external_id: string }>(
        `SELECT external_id FROM integration_pick WHERE binding_id = $1 AND NOT included`,
        [binding.id],
      )
    ).rows.map((r) => r.external_id),
  )
  const ids: string[] = []
  let page: string | null = null
  // Bounded: a list that is mostly excluded still ends.
  for (let i = 0; i < Math.ceil(want / 100) + 20 && ids.length < want; i++) {
    const res = await object.browse(conn, { search: null, page, limit: 100 })
    for (const r of res.records) {
      if (ids.length >= want) break
      if (!excluded.has(r.externalId) && !ids.includes(r.externalId)) ids.push(r.externalId)
    }
    if (!res.nextPage) break
    page = res.nextPage
  }
  await pool.query(
    `UPDATE integration_binding SET scope_ids = $2::jsonb, updated_at = now() WHERE id = $1`,
    [binding.id, JSON.stringify(ids)],
  )
  return { ...binding, scopeIds: ids }
}

/**
 * "newest": a linked object that fell out of the top N is frozen — its record
 * stays, linked, and simply stops updating. Marked seen, so a full pull's sweep
 * doesn't mistake it for deleted upstream.
 */
const freeze = (binding: Binding, externalId: string) =>
  pool.query(
    `UPDATE integration_link SET seen_at = now()
      WHERE binding_id = $1 AND external_id = $2 AND remote_deleted_at IS NULL`,
    [binding.id, externalId],
  )

// ── jobs ──────────────────────────────────────────────────────────────────────

const enqueue = (job: Parameters<typeof enqueueJob>[1]) =>
  AppRuntime.runPromise(Effect.flatMap(PgClient.PgClient, (sql) => enqueueJob(sql, job)))

/** Does this binding sync right now? Enabled, and with a target concept. */
export const isLive = (binding: Binding) => binding.enabled && binding.conceptId !== null

/** Queue a pull — none for a binding that is off. */
export const enqueuePull = async (binding: Binding) =>
  !isLive(binding)
    ? null
    : enqueue({
        orgId: binding.orgId,
        kind: PULL_JOB,
        payload: { bindingId: binding.id },
        dedupeKey: `${PULL_JOB}:${binding.id}`,
        maxAttempts: PULL_MAX_ATTEMPTS,
      })

export const enqueueFetch = async (binding: Binding, externalId: string) =>
  !isLive(binding)
    ? null
    : enqueue({
        orgId: binding.orgId,
        kind: FETCH_JOB,
        payload: { bindingId: binding.id, externalId },
        dedupeKey: `${FETCH_JOB}:${binding.id}:${externalId}`,
      })

/** Map a connector failure onto the queue's retry semantics. */
export const toJobError = (connectorId: string, action: string, e: unknown) => {
  if (e instanceof SyncFatal) return new JobFatal({ message: e.message })
  logConnectorError(connectorId, action, e)
  const status = statusOf(e)
  // Bad credentials won't fix themselves; the next reconcile tick tries afresh.
  if (status === 401 || status === 403) return new JobFatal({ message: publicConnectorError(e) })
  return new JobRetry({ message: publicConnectorError(e) })
}

const payloadOf = (job: Job) => (job.payload ?? {}) as { bindingId?: string; externalId?: string }

export const pullJobHandler = (job: Job) =>
  Effect.gen(function* () {
    const { bindingId } = payloadOf(job)
    if (!bindingId) return yield* Effect.fail(new JobFatal({ message: "missing bindingId" }))
    const result = yield* Effect.tryPromise({
      try: () => runPull(bindingId),
      catch: (e) => toJobError("sync", `pull ${bindingId}`, e),
    }).pipe(
      Effect.tapError((err) =>
        Effect.promise(() => setBindingError(bindingId, err.message).catch(() => undefined)),
      ),
    )
    // Out of time budget: progress is saved, carry on as the next attempt.
    if (!result.done) return yield* Effect.fail(new JobRetry({ message: "continuing", afterMs: 0 }))
  })

export const fetchJobHandler = (job: Job) =>
  Effect.gen(function* () {
    const { bindingId, externalId } = payloadOf(job)
    if (!bindingId || !externalId)
      return yield* Effect.fail(new JobFatal({ message: "missing bindingId/externalId" }))
    yield* Effect.tryPromise({
      try: () => runFetch(bindingId, externalId),
      catch: (e) => toJobError("sync", `fetch ${bindingId}/${externalId}`, e),
    })
  })

// ── orchestration ─────────────────────────────────────────────────────────────

/** Ensure every binding of a connection and queue a pull for each — connect and
 *  "Sync now". `full` forgets the cursor so the pull is a full snapshot. */
export const syncConnection = async (
  connector: AnyConnector,
  conn: unknown,
  opts: { readonly full?: boolean } = {},
): Promise<ReadonlyArray<Binding>> => {
  const bindings: Binding[] = []
  for (const object of connector.sync?.objects ?? []) {
    const binding = await ensureBinding(connector, conn, object)
    if (opts.full && !binding.cursor?.run) await saveCursor(binding.id, {})
    await enqueuePull(binding)
    bindings.push(binding)
  }
  return bindings
}

/**
 * Membership changed (someone joined, was deactivated or came back): values a
 * connector derives from members — "Assigned to" matched by email — may now
 * differ for records whose remote never changed, which an incremental pull won't
 * revisit. Queue a full pull for every live binding of the org instead of
 * waiting for the daily one. Best-effort: never fails the membership change.
 */
export const resyncOrg = async (orgId: string): Promise<void> => {
  try {
    const r = await pool.query<BindingRow>(
      `SELECT * FROM integration_binding
        WHERE org_id = $1 AND enabled AND concept_id IS NOT NULL`,
      [orgId],
    )
    for (const row of r.rows) {
      const binding = toBinding(row)
      // Mid-run pulls keep their place; the next one after it is full.
      if (!binding.cursor?.run) await saveCursor(binding.id, {})
      await enqueuePull(binding)
    }
  } catch (e) {
    logConnectorError("sync", `resync org ${orgId}`, e)
  }
}

/** One reconcile pass: queue a pull for every binding whose last one is stale. */
export const reconcileOnce = async (now = Date.now()): Promise<number> => {
  let queued = 0
  for (const connector of allConnectors()) {
    if (!connector.sync) continue
    const every = connector.sync.reconcileEveryMs ?? DEFAULT_RECONCILE_MS
    let conns: ReadonlyArray<unknown>
    try {
      conns = await connector.activeConnections()
    } catch (e) {
      logConnectorError(connector.id, "list connections", e)
      continue
    }
    for (const conn of conns) {
      for (const object of connector.sync.objects) {
        try {
          const binding = await ensureBinding(connector, conn, object)
          if (binding.lastSyncAt && now - binding.lastSyncAt.getTime() < every) continue
          if ((await enqueuePull(binding)) !== null) queued++
        } catch (e) {
          logConnectorError(connector.id, `reconcile ${object.type}`, e)
        }
      }
    }
  }
  return queued
}

/**
 * The generic inbound webhook: the connector routes + verifies, the machinery
 * dedupes and queues re-fetches. Never writes the payload anywhere.
 */
export const receiveWebhook = async (connector: AnyConnector, req: Request): Promise<Response> => {
  if (!connector.webhook) return Response.json({ error: "not found" }, { status: 404 })
  const raw = await req.text()
  let result: WebhookResult<unknown> | Response
  try {
    result = await connector.webhook.receive(req, raw)
  } catch (e) {
    logConnectorError(connector.id, "webhook", e)
    return Response.json({ error: "webhook failed" }, { status: 500 })
  }
  if (result instanceof Response) return result
  const ref = connector.ref(result.conn)
  const fresh = await pool.query(
    `INSERT INTO integration_webhook_event (connector, org_id, connection_id, dedupe_key, summary)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connector, dedupe_key) DO NOTHING RETURNING id`,
    [connector.id, ref.orgId, ref.id, result.dedupeKey, JSON.stringify(result.summary ?? {})],
  )
  if (fresh.rowCount === 0) return Response.json({ ok: true, duplicate: true })
  for (const change of result.changes) {
    const object = connector.sync?.objects.find((o) => o.type === change.objectType)
    if (!object) continue
    const binding = await ensureBinding(connector, result.conn, object)
    if (change.externalId) await enqueueFetch(binding, change.externalId)
    else await enqueuePull(binding)
  }
  return Response.json({ ok: true })
}
