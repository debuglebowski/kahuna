import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import { enqueueJob, type Job, JobFatal, JobRetry, RecordService } from "#engine"
import { pool } from "../db"
import { AppRuntime, runEngineOrThrow, systemScope } from "../runtime"
import { assertIdle, MappingInvalid } from "./mapping"
import { bindingById, FETCH_JOB, PULL_JOB, RESET_JOB, setBindingError } from "./sync"
import { PUSH_JOB } from "./twoWay"

/**
 * "Reset" one binding: switch it off and take back everything it imported, so a
 * later Enable starts from nothing. Config (mapping, mode, Records scope) stays.
 *
 * A record the sync CREATED is purged — not archived: an archived copy still
 * holds its unique values, so the re-import would collide with it. A record it
 * ADOPTED (matched by key in a member's concept) was the member's before, so it
 * stays, just unlinked. A record another binding still holds stays too (its
 * ownership passes on), as does one the engine refuses to purge — another record
 * still references it.
 *
 * The purge runs as a job (thousands of records outlive a request): each link is
 * dropped as soon as its record is settled, so a crashed or out-of-time run
 * resumes where it stopped. Until it finishes the binding refuses every setup
 * change (`assertNotResetting`).
 */

const RESET_BUDGET_MS = 4 * 60_000
const BATCH = 200

/** Whether the reset would purge a link's record — the one place this is decided. */
const OURS = `(l.created_record OR c.managed_by IS NOT DISTINCT FROM b.connector)`
const SHARED = `EXISTS (SELECT 1 FROM integration_link o
                  WHERE o.record_id = l.record_id AND o.binding_id <> l.binding_id
                    AND o.remote_deleted_at IS NULL)`

export interface ResetPreview {
  /** Records the reset deletes. */
  readonly purge: number
  /** Records it leaves in place, unlinked (adopted, or held by another binding). */
  readonly keep: number
}

export const resetPreview = async (orgId: string, bindingId: string): Promise<ResetPreview> => {
  const r = await pool.query<{ purge: number; keep: number }>(
    `SELECT count(*) FILTER (WHERE ${OURS} AND NOT ${SHARED})::int AS purge,
            count(*) FILTER (WHERE NOT (${OURS} AND NOT ${SHARED}))::int AS keep
       FROM integration_link l
       JOIN integration_binding b ON b.id = l.binding_id
       JOIN records r ON r.id = l.record_id
       LEFT JOIN concepts c ON c.id = r.concept_id
      WHERE l.binding_id = $1 AND l.org_id = $2`,
    [bindingId, orgId],
  )
  return { purge: r.rows[0]?.purge ?? 0, keep: r.rows[0]?.keep ?? 0 }
}

/** Switch the binding off, drop its queued work and start the purge job. */
export const resetBinding = async (orgId: string, bindingId: string, actor: string) => {
  const binding = await bindingById(bindingId)
  if (!binding || binding.orgId !== orgId) throw new MappingInvalid("NOT_FOUND")
  // Local edits waiting to be pushed would be thrown away with their records.
  await assertIdle(binding.id)
  // Off first: from here no pull, fetch or push starts for this binding.
  await pool.query(
    `UPDATE integration_binding
        SET enabled = false, cursor = '{}'::jsonb, last_sync_at = NULL,
            last_full_sync_at = NULL, last_error = NULL, updated_at = now()
      WHERE id = $1`,
    [binding.id],
  )
  // A pull that claimed just before would write over the reset: let it finish.
  await assertIdle(binding.id)
  await pool.query(
    `DELETE FROM jobs WHERE kind = ANY($1::text[]) AND status IN ('pending', 'dead')
        AND payload->>'bindingId' = $2`,
    [[PULL_JOB, FETCH_JOB, PUSH_JOB], binding.id],
  )
  await AppRuntime.runPromise(
    Effect.flatMap(PgClient.PgClient, (sql) =>
      enqueueJob(sql, {
        orgId,
        kind: RESET_JOB,
        payload: { bindingId: binding.id, actor },
        dedupeKey: `${RESET_JOB}:${binding.id}`,
        maxAttempts: 20,
      }),
    ),
  )
}

/** Purge every version of a lineage. False when the engine refuses (still referenced). */
const purgeRecord = async (orgId: string, actor: string, connector: string, recordId: string) => {
  const versions = await pool.query<{ id: string }>(
    `SELECT id FROM record_versions WHERE org_id = $1 AND record_id = $2 ORDER BY version_seq DESC`,
    [orgId, recordId],
  )
  for (const v of versions.rows) {
    try {
      await runEngineOrThrow(
        systemScope(orgId, actor, connector),
        Effect.flatMap(RecordService, (r) => r.purge({ recordVersionId: v.id })),
      )
    } catch {
      return false
    }
  }
  return true
}

/** One pass of the purge. `done` false = out of time, carry on as the next attempt. */
export const runReset = async (
  bindingId: string,
  actor: string,
  budgetMs = RESET_BUDGET_MS,
): Promise<{ readonly done: boolean; readonly purged: number; readonly kept: number }> => {
  const started = Date.now()
  let purged = 0
  let kept = 0
  let refused = 0
  for (;;) {
    const batch = await pool.query<{
      id: string
      org_id: string
      connector: string
      record_id: string
      exists: boolean
      ours: boolean
      shared: boolean
    }>(
      `SELECT l.id, l.org_id, b.connector, l.record_id::text AS record_id, r.id IS NOT NULL AS exists,
              r.id IS NOT NULL AND ${OURS} AS ours, ${SHARED} AS shared
         FROM integration_link l
         JOIN integration_binding b ON b.id = l.binding_id
         LEFT JOIN records r ON r.id = l.record_id
         LEFT JOIN concepts c ON c.id = r.concept_id
        WHERE l.binding_id = $1
        ORDER BY l.id
        LIMIT ${BATCH}`,
      [bindingId],
    )
    if (batch.rows.length === 0) break
    for (const link of batch.rows) {
      if (link.exists && link.ours) {
        if (link.shared) {
          // Another binding keeps it alive — and inherits the right to purge it.
          await pool.query(
            `UPDATE integration_link SET created_record = true, updated_at = now()
              WHERE record_id = $1 AND binding_id <> $2`,
            [link.record_id, bindingId],
          )
          kept++
        } else if (await purgeRecord(link.org_id, actor, link.connector, link.record_id)) purged++
        else {
          kept++
          refused++
        }
      } else if (link.exists) kept++
      // Pending changes / conflicts hang off the link and go with it.
      await pool.query(`DELETE FROM integration_link WHERE id = $1`, [link.id])
    }
    if (Date.now() - started >= budgetMs) return { done: false, purged, kept }
  }
  if (refused > 0)
    await setBindingError(
      bindingId,
      `Reset kept ${refused} record${refused === 1 ? "" : "s"} that other records still reference`,
    )
  return { done: true, purged, kept }
}

export const resetJobHandler = (job: Job) =>
  Effect.gen(function* () {
    const { bindingId, actor } = (job.payload ?? {}) as { bindingId?: string; actor?: string }
    if (!bindingId || !actor)
      return yield* Effect.fail(new JobFatal({ message: "missing bindingId/actor" }))
    const result = yield* Effect.tryPromise({
      try: () => runReset(bindingId, actor),
      catch: (e) => new JobRetry({ message: e instanceof Error ? e.message : String(e) }),
    })
    if (!result.done) return yield* Effect.fail(new JobRetry({ message: "continuing", afterMs: 0 }))
  })
