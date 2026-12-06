import { PgClient } from "@effect/sql-pg"
import { Duration, Effect, Schema } from "effect"

/**
 * The durable job queue (`jobs` table — see the schema comment for the model).
 *
 * Producers call `enqueueJob` with the SAME `sql` they are writing with, inside
 * their transaction: the job commits or rolls back with the change that caused
 * it. A worker (`runJobsOnce`, driven by the server's job tick) claims due jobs,
 * runs the handler registered for each `kind`, and records the outcome.
 *
 * Handlers MUST be idempotent: a lease that expires mid-run (crash, a run longer
 * than the lease) hands the job to another worker, so a job can run twice.
 *
 * A handler signals how it failed:
 *   - `JobRetry`   — try again (optionally after `afterMs`, e.g. a Retry-After).
 *   - `JobFatal`   — never going to work; go straight to `dead`.
 *   - anything else (error or defect) — retried with exponential backoff.
 * After `max_attempts` a job is `dead`: kept, visible, and re-queueable.
 */

type Sql = PgClient.PgClient

export type JobStatus = "pending" | "running" | "done" | "dead"

export interface Job {
  readonly id: number
  readonly orgId: string | null
  readonly kind: string
  readonly orderingKey: string | null
  readonly dedupeKey: string | null
  readonly payload: unknown
  readonly status: JobStatus
  readonly attempts: number
  readonly maxAttempts: number
  readonly runAfter: Date
  readonly lastError: string | null
  readonly createdAt: Date
  readonly finishedAt: Date | null
}

interface JobRow {
  readonly id: number | string
  readonly org_id: string | null
  readonly kind: string
  readonly ordering_key: string | null
  readonly dedupe_key: string | null
  readonly payload: unknown
  readonly status: JobStatus
  readonly attempts: number
  readonly max_attempts: number
  readonly run_after: Date
  readonly last_error: string | null
  readonly created_at: Date
  readonly finished_at: Date | null
}

const toJob = (r: JobRow): Job => ({
  id: Number(r.id),
  orgId: r.org_id,
  kind: r.kind,
  orderingKey: r.ordering_key,
  dedupeKey: r.dedupe_key,
  payload: r.payload,
  status: r.status,
  attempts: r.attempts,
  maxAttempts: r.max_attempts,
  runAfter: r.run_after,
  lastError: r.last_error,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
})

/** Retry, optionally after a server-specified delay (e.g. `Retry-After`). */
export class JobRetry extends Schema.TaggedError<JobRetry>()("JobRetry", {
  message: Schema.String,
  afterMs: Schema.optional(Schema.Number),
}) {}

/** Permanent failure — retrying cannot help. The job goes straight to `dead`. */
export class JobFatal extends Schema.TaggedError<JobFatal>()("JobFatal", {
  message: Schema.String,
}) {}

export interface EnqueueJob {
  readonly orgId: string | null
  readonly kind: string
  readonly payload?: unknown
  /** Jobs sharing a key run strictly in enqueue order. */
  readonly orderingKey?: string
  /** At most one pending/running job per key; a duplicate enqueue is a no-op. */
  readonly dedupeKey?: string
  readonly maxAttempts?: number
  /** Not before this many ms from now. */
  readonly delayMs?: number
}

/**
 * Enqueue one job. Pass the `sql` of the transaction the job belongs to. Returns
 * the new job's id, or null when `dedupeKey` matched a job already waiting.
 */
export const enqueueJob = (sql: Sql, job: EnqueueJob) =>
  Effect.map(
    sql<{ readonly id: number | string }>`
      INSERT INTO jobs (org_id, kind, payload, ordering_key, dedupe_key, max_attempts, run_after)
      VALUES (
        ${job.orgId}, ${job.kind}, ${sql.json(job.payload ?? {})},
        ${job.orderingKey ?? null}, ${job.dedupeKey ?? null}, ${job.maxAttempts ?? 10},
        now() + (${job.delayMs ?? 0} * interval '1 millisecond'))
      ON CONFLICT (dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running')
        DO NOTHING
      RETURNING id`,
    (rows) => (rows[0] ? Number(rows[0].id) : null),
  )

export interface ClaimOptions {
  /** Only these kinds — the ones the caller can actually run. */
  readonly kinds: ReadonlyArray<string>
  readonly batch?: number
  readonly leaseMs?: number
}

/**
 * Claim up to `batch` due jobs: pending and due, or running with an expired
 * lease. A job whose `ordering_key` has an older unfinished sibling is skipped —
 * so one batch never holds two jobs of the same key, and a key's jobs never
 * overtake each other. Concurrent claimers never take the same row
 * (`SKIP LOCKED`); a younger sibling stays blocked while an older one is
 * pending/running/dead, whoever holds it.
 */
export const claimJobs = (sql: Sql, opts: ClaimOptions) =>
  opts.kinds.length === 0
    ? Effect.succeed([] as ReadonlyArray<Job>)
    : Effect.map(
        sql<JobRow>`
          UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = now(),
            lease_until = now() + (${opts.leaseMs ?? 300_000} * interval '1 millisecond')
          WHERE id IN (
            SELECT j.id FROM jobs j
            WHERE ((j.status = 'pending' AND j.run_after <= now())
                OR (j.status = 'running' AND j.lease_until < now()))
              AND ${sql.in("j.kind", opts.kinds)}
              AND (j.ordering_key IS NULL OR NOT EXISTS (
                SELECT 1 FROM jobs o
                WHERE o.ordering_key = j.ordering_key AND o.id < j.id AND o.status <> 'done'))
            ORDER BY j.run_after, j.id
            LIMIT ${opts.batch ?? 20}
            FOR UPDATE SKIP LOCKED)
          RETURNING *`,
        (rows) => rows.map(toJob).sort((a, b) => a.id - b.id),
      )

export const completeJob = (sql: Sql, id: number) =>
  sql`
    UPDATE jobs SET status = 'done', finished_at = now(), updated_at = now(),
      lease_until = NULL, last_error = NULL
    WHERE id = ${id}`.pipe(Effect.asVoid)

const BACKOFF_BASE_MS = 2_000
const BACKOFF_CAP_MS = 3_600_000

/** Exponential backoff with jitter: attempt 1 → ~1–2s, doubling, capped at 1h. */
export const backoffMs = (attempts: number, random: () => number = Math.random) => {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1))
  return Math.round(ceiling * (0.5 + random() / 2))
}

/**
 * Record a failed run: back to `pending` after a backoff, or `dead` when it was
 * fatal or used its last attempt.
 */
export const failJob = (
  sql: Sql,
  job: Pick<Job, "id" | "attempts" | "maxAttempts">,
  failure: { readonly message: string; readonly fatal?: boolean; readonly afterMs?: number },
) => {
  const dead = failure.fatal === true || job.attempts >= job.maxAttempts
  const message = failure.message.slice(0, 2000)
  return dead
    ? sql`
        UPDATE jobs SET status = 'dead', last_error = ${message}, lease_until = NULL,
          finished_at = now(), updated_at = now()
        WHERE id = ${job.id}`.pipe(Effect.asVoid)
    : sql`
        UPDATE jobs SET status = 'pending', last_error = ${message}, lease_until = NULL,
          updated_at = now(),
          run_after = now() + (${failure.afterMs ?? backoffMs(job.attempts)} * interval '1 millisecond')
        WHERE id = ${job.id}`.pipe(Effect.asVoid)
}

/** Put a dead job back in line with a fresh attempt budget. */
export const requeueJob = (sql: Sql, id: number) =>
  Effect.map(
    sql<{ readonly id: number | string }>`
      UPDATE jobs SET status = 'pending', attempts = 0, run_after = now(), lease_until = NULL,
        finished_at = NULL, updated_at = now()
      WHERE id = ${id} AND status = 'dead'
      RETURNING id`,
    (rows) => rows.length > 0,
  )

/**
 * Mark the waiting job with this dedupe key done — for a producer that did the
 * work itself right after commit (the fast path) and only needs the job as the
 * crash/outage fallback. A job a worker is running right now is left alone.
 */
export const completeJobByDedupeKey = (sql: Sql, dedupeKey: string) =>
  sql`
    UPDATE jobs SET status = 'done', finished_at = now(), updated_at = now(), last_error = NULL
    WHERE dedupe_key = ${dedupeKey} AND status = 'pending'`.pipe(Effect.asVoid)

/** Note a failed fast-path attempt on the waiting job (the worker retries it). */
export const noteJobError = (sql: Sql, dedupeKey: string, message: string) =>
  sql`
    UPDATE jobs SET last_error = ${message.slice(0, 2000)}, updated_at = now()
    WHERE dedupe_key = ${dedupeKey} AND status = 'pending'`.pipe(Effect.asVoid)

export interface ListJobsFilter {
  readonly orgId?: string
  readonly kind?: string
  readonly kindPrefix?: string
  readonly status?: JobStatus
  readonly limit?: number
}

export const listJobs = (sql: Sql, filter: ListJobsFilter = {}) =>
  Effect.map(
    sql<JobRow>`
      SELECT * FROM jobs
      WHERE true
        ${filter.orgId !== undefined ? sql`AND org_id = ${filter.orgId}` : sql``}
        ${filter.kind !== undefined ? sql`AND kind = ${filter.kind}` : sql``}
        ${filter.kindPrefix !== undefined ? sql`AND kind LIKE ${`${filter.kindPrefix}%`}` : sql``}
        ${filter.status !== undefined ? sql`AND status = ${filter.status}` : sql``}
      ORDER BY id DESC
      LIMIT ${filter.limit ?? 100}`,
    (rows) => rows.map(toJob),
  )

// ── the worker ────────────────────────────────────────────────────────────────

/** Runs one job. Fail with `JobRetry` / `JobFatal` to steer the outcome. */
export type JobHandler<R = never> = (job: Job) => Effect.Effect<void, unknown, R>

export interface RunJobsOptions {
  readonly batch?: number
  readonly leaseMs?: number
  readonly concurrency?: number
}

export interface RunJobsResult {
  readonly claimed: number
  readonly done: number
  readonly failed: number
}

const failureOf = (
  error: unknown,
): { readonly message: string; readonly fatal?: boolean; readonly afterMs?: number } => {
  if (error instanceof JobFatal) return { message: error.message, fatal: true }
  if (error instanceof JobRetry) return { message: error.message, afterMs: error.afterMs }
  if (error instanceof Error) return { message: error.message || error.name }
  if (typeof error === "object" && error !== null && "_tag" in error)
    return { message: String((error as { _tag: unknown })._tag) }
  return { message: String(error) }
}

/**
 * One worker pass: claim due jobs for the registered kinds, run them (up to
 * `concurrency` at once — safe, a batch never holds two jobs of one key), and
 * record each outcome. A handler is cut off at the lease so it cannot outlive
 * its claim. Never fails.
 */
export const runJobsOnce = <R>(
  handlers: Readonly<Record<string, JobHandler<R>>>,
  opts: RunJobsOptions = {},
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const leaseMs = opts.leaseMs ?? 300_000
    const claimed = yield* claimJobs(sql, {
      kinds: Object.keys(handlers),
      batch: opts.batch,
      leaseMs,
    })
    let done = 0
    let failed = 0
    yield* Effect.forEach(
      claimed,
      (job) => {
        const handler = handlers[job.kind]
        const run = handler
          ? handler(job).pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(Math.max(1_000, leaseMs - 1_000)),
                orElse: () =>
                  Effect.fail(new JobRetry({ message: `timed out after ${leaseMs}ms` })),
              }),
            )
          : Effect.fail(new JobRetry({ message: `no handler for ${job.kind}` }))
        return run.pipe(
          Effect.matchCauseEffect({
            onSuccess: () => {
              done++
              return completeJob(sql, job.id)
            },
            onFailure: (cause) => {
              failed++
              const error = cause.reasons.find((r) => r._tag === "Fail")
              const defect = cause.reasons.find((r) => r._tag === "Die")
              const failure = error
                ? failureOf(error.error)
                : defect
                  ? failureOf(defect.defect)
                  : { message: "interrupted" }
              return failJob(sql, job, failure)
            },
          }),
          Effect.catchCause(() => Effect.void),
        )
      },
      { concurrency: opts.concurrency ?? 4, discard: true },
    )
    return { claimed: claimed.length, done, failed } satisfies RunJobsResult
  })
