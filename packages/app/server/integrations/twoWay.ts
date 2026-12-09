import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import { enqueueJob, type Job, JobFatal } from "#engine"
import { pool } from "../db"
import type { AnySyncObject } from "./connector"
import {
  applyRemote,
  applyRemoteDeletion,
  type Binding,
  bindingById,
  connectorById,
  headOfRecord,
  loadContext,
  norm,
  SyncFatal,
  same,
  toFieldState,
  toJobError,
} from "./sync"

/**
 * Two-way sync: local edits to a binding in mode "two_way" are saved locally
 * FIRST and pushed later, so editing works while the provider is unreachable.
 *
 *   edit (use-case) ─┬─ record version update ─┐ one transaction
 *                    ├─ integration_pending_change rows
 *                    └─ integration.push job {bindingId, linkId}, ordered per link
 *
 *   push job: fetch remote → per field, compare against the link's base (the last
 *   values both sides agreed on):
 *     remote == base         → only we changed it: push
 *     remote == local        → already there: nothing to do
 *     otherwise              → CONFLICT: remote wins on the record, the local value
 *                              is kept in integration_conflict for a member to pick
 *
 * A pull never overwrites a field with a pending change (see `applyRemote`).
 * Pushed writes are mirrored back through `applyRemote`, never the use-cases, so
 * they create no pending rows — no echo.
 */

export const PUSH_JOB = "integration.push"
const PUSH_MAX_ATTEMPTS = 25

/** Where a local write to a synced record goes, when it goes anywhere. */
export interface TwoWayTarget {
  readonly binding: Binding
  readonly object: AnySyncObject
  /** The record's link in `binding`; null for a create. */
  readonly linkId: string | null
  /** Writable field ids → their spec keys. */
  readonly writable: ReadonlyMap<string, string>
}

const writableOf = (binding: Binding, object: AnySyncObject) =>
  new Map(
    (object.push?.writable ?? []).flatMap((key) => {
      const fieldId = binding.fieldMap[key]
      return fieldId ? [[fieldId, key] as const] : []
    }),
  )

/** Pushes only while the binding is on — a paused two-way binding is read-only. */
const pushable = (binding: Binding) =>
  binding.mode === "two_way" && binding.enabled ? pushableObject(binding) : null

/**
 * The two-way target of a write to `recordId` (or of a create in `conceptId`
 * when `recordId` is null). Unambiguous or nothing: a record held by more than
 * one live link (one meeting in two calendars) has no single remote to push to,
 * so it stays read-only; a create needs exactly one two-way binding that can
 * create.
 */
export const twoWayTargetFor = (
  orgId: string,
  conceptId: string,
  recordId: string | null,
): Effect.Effect<TwoWayTarget | null, unknown, PgClient.PgClient> =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    if (recordId) {
      const links = yield* sql<{ id: string; binding_id: string }>`
        SELECT l.id, l.binding_id FROM integration_link l
         WHERE l.org_id = ${orgId} AND l.record_id = ${recordId} AND l.remote_deleted_at IS NULL`
      if (links.length !== 1) return null
      const link = links[0]!
      const binding = yield* Effect.promise(() => bindingById(link.binding_id))
      if (!binding || binding.conceptId !== conceptId) return null
      const object = pushable(binding)
      if (!object) return null
      return { binding, object, linkId: link.id, writable: writableOf(binding, object) }
    }
    const rows = yield* sql<{ id: string }>`
      SELECT id FROM integration_binding
       WHERE org_id = ${orgId} AND concept_id = ${conceptId} AND mode = 'two_way'
         AND enabled`
    if (rows.length !== 1) return null
    const binding = yield* Effect.promise(() => bindingById(rows[0]!.id))
    const object = binding ? pushable(binding) : null
    if (!binding || !object?.push?.create) return null
    return { binding, object, linkId: null, writable: writableOf(binding, object) }
  })

/**
 * The fields a record's live links sync, i.e. the ones a member may not edit
 * freely (unless two-way makes them writable). On a connector's own concept
 * every synced field is also marked `fields.managed_by`; on a member's own
 * concept nothing is marked — the lock is per RECORD, so their unlinked records
 * stay fully editable.
 */
export const syncedFieldLocks = (
  orgId: string,
  recordId: string,
): Effect.Effect<{ fieldIds: Set<string>; connector: string } | null, unknown, PgClient.PgClient> =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const rows = yield* sql<{ connector: string; field_map: Record<string, string> }>`
      SELECT b.connector, b.field_map FROM integration_link l
        JOIN integration_binding b ON b.id = l.binding_id
       WHERE l.org_id = ${orgId} AND l.record_id = ${recordId} AND l.remote_deleted_at IS NULL`
    if (rows.length === 0) return null
    const fieldIds = new Set<string>()
    for (const r of rows) for (const id of Object.values(r.field_map ?? {})) fieldIds.add(id)
    return { fieldIds, connector: rows[0]!.connector }
  })

/**
 * Queue a local write for pushing — call inside the transaction that made it.
 * `fieldValues` holds the record's resulting values for the written writable
 * fields; for a create pass `null` (the push sends every writable field).
 * Returns the link (created for a create, with no external id until pushed).
 */
export const queuePush = (
  target: TwoWayTarget,
  recordId: string,
  fieldValues: Readonly<Record<string, unknown>> | null,
): Effect.Effect<string, unknown, PgClient.PgClient> =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const orgId = target.binding.orgId
    let linkId = target.linkId
    if (!linkId) {
      const [link] = yield* sql<{ id: string }>`
        INSERT INTO integration_link (binding_id, org_id, external_id, record_id)
        VALUES (${target.binding.id}, ${orgId}, NULL, ${recordId}) RETURNING id`
      linkId = link!.id
    }
    const rows =
      fieldValues === null
        ? [{ field_id: null as string | null, value: null as unknown }]
        : Object.entries(fieldValues).map(([field_id, value]) => ({ field_id, value }))
    for (const row of rows) {
      yield* sql`
        INSERT INTO integration_pending_change (link_id, org_id, field_id, value)
        VALUES (${linkId}, ${orgId}, ${row.field_id}, ${sql.json(norm(row.value) ?? null)})`
    }
    // No dedupe: a job already running has read its rows, so a later edit needs
    // its own job. The ordering key keeps them strictly one after another; a job
    // that finds nothing left is a no-op.
    yield* enqueueJob(sql, {
      orgId,
      kind: PUSH_JOB,
      payload: { bindingId: target.binding.id, linkId },
      orderingKey: `${PUSH_JOB}:${linkId}`,
      maxAttempts: PUSH_MAX_ATTEMPTS,
    })
    return linkId
  })

interface PendingRow {
  id: number
  field_id: string | null
  value: unknown
}

export interface PushResult {
  readonly pushed: ReadonlyArray<string>
  readonly conflicts: ReadonlyArray<string>
  readonly created: string | null
}

const NOTHING: PushResult = { pushed: [], conflicts: [], created: null }

/** Push one link's pending edits. Safe to re-run: it reads what's pending now. */
export const runPush = async (bindingId: string, linkId: string): Promise<PushResult> => {
  const { binding, object, conn, ref } = await loadContext(bindingId)
  const push = object.push
  if (!push) throw new SyncFatal(`${binding.connector}/${binding.objectType} cannot push`)
  const link = (
    await pool.query<{
      id: string
      record_id: string
      external_id: string | null
      base_state: Record<string, unknown>
    }>(
      `SELECT id, record_id, external_id, base_state FROM integration_link
        WHERE id = $1 AND binding_id = $2`,
      [linkId, bindingId],
    )
  ).rows[0]
  if (!link) return NOTHING // record purged; the cascade took its pending rows
  const pending = (
    await pool.query<PendingRow>(
      `SELECT id, field_id, value FROM integration_pending_change WHERE link_id = $1 ORDER BY id`,
      [linkId],
    )
  ).rows
  if (pending.length === 0) return NOTHING
  const upTo = Number(pending[pending.length - 1]!.id)
  const clear = () =>
    pool.query(`DELETE FROM integration_pending_change WHERE link_id = $1 AND id <= $2`, [
      linkId,
      upTo,
    ])
  const writable = writableOf(binding, object)
  const head = await headOfRecord(binding.orgId, link.record_id)

  if (!link.external_id) {
    if (!push.create)
      throw new SyncFatal(`${binding.connector}/${binding.objectType} cannot create`)
    if (!head) {
      await clear() // created then purged before it ever left: nothing to push
      return NOTHING
    }
    const values: Record<string, unknown> = {}
    for (const [fieldId, key] of writable) values[key] = norm(head.state?.[fieldId])
    const ext = await push.create(conn, values)
    // Claim the id at once, so a pull racing this can't mint a second record.
    await pool.query(
      `UPDATE integration_link SET external_id = $2, updated_at = now() WHERE id = $1`,
      [linkId, ext.externalId],
    )
    // Picked records only: the one made here is picked, or the next pull drops it.
    if (binding.scopeMode === "selected")
      await pool.query(
        `INSERT INTO integration_pick (binding_id, org_id, external_id, included)
         VALUES ($1, $2, $3, true)
         ON CONFLICT (binding_id, external_id) DO UPDATE SET included = true`,
        [binding.id, binding.orgId, ext.externalId],
      )
    // "newest": it is the newest now — in the top N until the next pull rolls it.
    if (binding.scopeMode === "newest")
      await pool.query(
        `UPDATE integration_binding
            SET scope_ids = COALESCE(scope_ids, '[]'::jsonb) || jsonb_build_array($2::text)
          WHERE id = $1`,
        [binding.id, ext.externalId],
      )
    await clear()
    await applyRemote(binding, ref, ext)
    return { pushed: [...writable.values()], conflicts: [], created: ext.externalId }
  }

  // Newest local value per field (rows are in edit order).
  const latest = new Map<string, unknown>()
  for (const row of pending)
    if (row.field_id && writable.has(row.field_id)) latest.set(row.field_id, row.value)

  const remote = await object.fetchOne(conn, link.external_id)
  if (!remote) {
    // Edited here, deleted there: keep what was typed, follow the deletion.
    await pool.query(
      `INSERT INTO integration_conflict (link_id, org_id, record_id, kind, local_value)
       VALUES ($1, $2, $3, 'deleted', $4)`,
      [linkId, binding.orgId, link.record_id, JSON.stringify(Object.fromEntries(latest))],
    )
    await clear()
    await applyRemoteDeletion(binding, ref, link.external_id)
    return { pushed: [], conflicts: [...latest.keys()], created: null }
  }

  const theirs = toFieldState(binding, remote)
  const changes: Record<string, unknown> = {}
  const conflicts: Array<{ fieldId: string; local: unknown; remote: unknown; base: unknown }> = []
  for (const [fieldId, local] of latest) {
    const base = link.base_state[fieldId]
    // Not provided by the provider → it can't have changed there.
    const remoteValue = fieldId in theirs ? theirs[fieldId] : base
    if (same(remoteValue, local)) continue
    if (same(remoteValue, base)) changes[writable.get(fieldId)!] = local
    else conflicts.push({ fieldId, local, remote: remoteValue, base })
  }
  const after =
    Object.keys(changes).length > 0 ? await push.update(conn, link.external_id, changes) : remote
  for (const c of conflicts) {
    await pool.query(
      `INSERT INTO integration_conflict
         (link_id, org_id, record_id, kind, field_id, local_value, remote_value, base_value)
       VALUES ($1, $2, $3, 'field', $4, $5, $6, $7)`,
      [
        linkId,
        binding.orgId,
        link.record_id,
        c.fieldId,
        JSON.stringify(norm(c.local) ?? null),
        JSON.stringify(norm(c.remote) ?? null),
        JSON.stringify(norm(c.base) ?? null),
      ],
    )
  }
  // Clear BEFORE mirroring back, so the remote value lands on conflicted fields
  // and the pushed values become the new base.
  await clear()
  await applyRemote(binding, ref, after)
  return {
    pushed: Object.keys(changes),
    conflicts: conflicts.map((c) => writable.get(c.fieldId) ?? c.fieldId),
    created: null,
  }
}

export const pushJobHandler = (job: Job) =>
  Effect.gen(function* () {
    const { bindingId, linkId } = (job.payload ?? {}) as { bindingId?: string; linkId?: string }
    if (!bindingId || !linkId)
      return yield* Effect.fail(new JobFatal({ message: "missing bindingId/linkId" }))
    yield* Effect.tryPromise({
      try: () => runPush(bindingId, linkId),
      catch: (e) => toJobError("sync", `push ${bindingId}/${linkId}`, e),
    })
  })

// ── reads + resolution (for the UI) ──────────────────────────────────────────

export interface SyncConflict {
  readonly id: string
  readonly recordId: string
  readonly kind: "field" | "deleted"
  readonly fieldId: string | null
  readonly localValue: unknown
  readonly remoteValue: unknown
  readonly baseValue: unknown
  readonly createdAt: Date
  readonly connector: string
  readonly conceptId: string | null
  /** Display labels — null when the concept/field/title is gone or unset. */
  readonly conceptName: string | null
  readonly fieldName: string | null
  readonly recordTitle: string | null
}

export const listConflicts = async (
  orgId: string,
  filter: { readonly recordId?: string } = {},
): Promise<ReadonlyArray<SyncConflict>> => {
  const r = await pool.query<{
    id: string
    record_id: string
    kind: "field" | "deleted"
    field_id: string | null
    local_value: unknown
    remote_value: unknown
    base_value: unknown
    created_at: Date
    connector: string
    concept_id: string | null
    concept_name: string | null
    field_name: string | null
    record_title: unknown
  }>(
    `SELECT c.id, c.record_id, c.kind, c.field_id, c.local_value, c.remote_value, c.base_value,
            c.created_at, b.connector, b.concept_id, k.name AS concept_name, f.name AS field_name,
            (SELECT v.state -> k.title_field_id::text FROM record_versions v
              WHERE v.org_id = c.org_id AND v.record_id = c.record_id
              ORDER BY v.version_seq DESC LIMIT 1) AS record_title
       FROM integration_conflict c
       JOIN integration_link l ON l.id = c.link_id
       JOIN integration_binding b ON b.id = l.binding_id
       LEFT JOIN concepts k ON k.id::text = b.concept_id AND k.org_id = c.org_id
       LEFT JOIN fields f ON f.id::text = c.field_id AND f.org_id = c.org_id
      WHERE c.org_id = $1 AND c.resolved_at IS NULL
        AND ($2::uuid IS NULL OR c.record_id = $2::uuid)
      ORDER BY c.created_at DESC LIMIT 500`,
    [orgId, filter.recordId ?? null],
  )
  return r.rows.map((row) => ({
    id: row.id,
    recordId: row.record_id,
    kind: row.kind,
    fieldId: row.field_id,
    localValue: row.local_value,
    remoteValue: row.remote_value,
    baseValue: row.base_value,
    createdAt: row.created_at,
    connector: row.connector,
    conceptId: row.concept_id,
    conceptName: row.concept_name,
    fieldName: row.field_name,
    recordTitle:
      row.record_title === null || row.record_title === undefined ? null : String(row.record_title),
  }))
}

/** Mark a conflict settled. Returns it (for "keep mine", the caller re-applies
 *  `localValue` through the normal write path, which queues the push). */
export const resolveConflict = async (
  orgId: string,
  conflictId: string,
  resolution: "local" | "remote",
  actor: string,
): Promise<SyncConflict | null> => {
  const [conflict] = (await listConflicts(orgId)).filter((c) => c.id === conflictId)
  if (!conflict) return null
  if (resolution === "local" && conflict.kind !== "field") return null
  await pool.query(
    `UPDATE integration_conflict SET resolved_at = now(), resolution = $3, resolved_by = $4
      WHERE id = $1 AND org_id = $2 AND resolved_at IS NULL`,
    [conflictId, orgId, resolution, actor],
  )
  return conflict
}

/** Per-record sync state: which fields wait to be pushed, open conflicts. */
export const recordSyncState = async (orgId: string, recordId: string) => {
  const pending = await pool.query<{ field_id: string | null }>(
    `SELECT DISTINCT p.field_id FROM integration_pending_change p
       JOIN integration_link l ON l.id = p.link_id
      WHERE l.org_id = $1 AND l.record_id = $2`,
    [orgId, recordId],
  )
  // What it is synced from, right now (for "Stop syncing").
  const links = await pool.query<{ binding_id: string; connector: string; object_type: string }>(
    `SELECT b.id::text AS binding_id, b.connector, b.object_type
       FROM integration_link l JOIN integration_binding b ON b.id = l.binding_id
      WHERE l.org_id = $1 AND l.record_id::text = $2 AND l.remote_deleted_at IS NULL
        AND l.external_id IS NOT NULL`,
    [orgId, recordId],
  )
  return {
    pendingFieldIds: pending.rows.map((r) => r.field_id).filter((f): f is string => f !== null),
    pendingCreate: pending.rows.some((r) => r.field_id === null),
    conflicts: await listConflicts(orgId, { recordId }),
    syncedFrom: links.rows.map((l) => ({
      bindingId: l.binding_id,
      connector: l.connector,
      connectorLabel: connectorById(l.connector)?.label ?? l.connector,
      objectType: l.object_type,
    })),
  }
}

/** Switch a binding between one-way and two-way. Two-way only where the object can push. */
export const setBindingMode = async (
  orgId: string,
  bindingId: string,
  mode: "one_way" | "two_way",
): Promise<Binding | null> => {
  const binding = await bindingById(bindingId)
  if (!binding || binding.orgId !== orgId) return null
  if (mode === "two_way" && !pushableObject(binding)) {
    throw new SyncFatal(`${binding.connector}/${binding.objectType} cannot sync two-way`)
  }
  await pool.query(`UPDATE integration_binding SET mode = $2, updated_at = now() WHERE id = $1`, [
    bindingId,
    mode,
  ])
  return bindingById(bindingId)
}

/** The binding's sync object when it can push (two-way capable), else null. */
export const pushableObject = (binding: Binding): AnySyncObject | null => {
  const object = connectorById(binding.connector)?.sync?.objects.find(
    (o) => o.type === binding.objectType,
  )
  return object?.push ? object : null
}
