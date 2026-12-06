import { randomUUID } from "node:crypto"
import { PgClient } from "@effect/sql-pg"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import {
  backoffMs,
  claimJobs,
  enqueueJob,
  type Job,
  JobFatal,
  JobRetry,
  listJobs,
  requeueJob,
  runJobsOnce,
} from "../services/jobs"
import { newOrgId, testLayer } from "./harness"

/** A kind no other test (or file running in parallel) claims. */
const freshKind = () => `test.${randomUUID()}`

const statusOf = (kind: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    listJobs(sql, { kind }).pipe(Effect.map((jobs) => jobs.map((j) => j.status).reverse())),
  )

describe("jobs queue", () => {
  it.effect("an enqueued job runs once and is done", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      const seen: unknown[] = []
      yield* enqueueJob(sql, { orgId: null, kind, payload: { n: 1 } })
      const result = yield* runJobsOnce({
        [kind]: (job) => Effect.sync(() => seen.push(job.payload)),
      })
      expect(result).toEqual({ claimed: 1, done: 1, failed: 0 })
      expect(seen).toEqual([{ n: 1 }])
      expect(yield* statusOf(kind)).toEqual(["done"])
      expect((yield* runJobsOnce({ [kind]: () => Effect.void })).claimed).toBe(0)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("rolls back with the transaction it was enqueued in", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      const exit = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* enqueueJob(sql, { orgId: null, kind })
            return yield* Effect.fail("boom")
          }),
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* statusOf(kind)).toEqual([])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("dedupe: one waiting job per key; the key frees up once it's done", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      const dedupeKey = `${kind}:x`
      expect(yield* enqueueJob(sql, { orgId: null, kind, dedupeKey })).not.toBeNull()
      expect(yield* enqueueJob(sql, { orgId: null, kind, dedupeKey })).toBeNull()
      yield* runJobsOnce({ [kind]: () => Effect.void })
      expect(yield* enqueueJob(sql, { orgId: null, kind, dedupeKey })).not.toBeNull()
      expect(yield* statusOf(kind)).toEqual(["done", "pending"])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("jobs sharing an ordering key run strictly in order, even across failures", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      const orderingKey = `${kind}:record`
      for (const n of [1, 2, 3])
        yield* enqueueJob(sql, { orgId: null, kind, orderingKey, payload: { n } })
      // An unrelated key is not held up by this one.
      yield* enqueueJob(sql, { orgId: null, kind, orderingKey: `${kind}:other`, payload: { n: 9 } })

      const ran: number[] = []
      let failFirst = true
      const handler = (job: Job) =>
        Effect.gen(function* () {
          const n = (job.payload as { n: number }).n
          if (n === 1 && failFirst) {
            failFirst = false
            return yield* Effect.fail(new JobRetry({ message: "flaky", afterMs: 0 }))
          }
          ran.push(n)
        })

      // Pass 1: only the head of each key is claimable; #1 fails.
      const first = yield* runJobsOnce({ [kind]: handler })
      expect(first.claimed).toBe(2)
      expect(ran).toEqual([9])
      // Then the key drains one job per pass, in order.
      for (let i = 0; i < 5; i++) yield* runJobsOnce({ [kind]: handler })
      expect(ran).toEqual([9, 1, 2, 3])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("concurrent claimers never take the same job", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      for (let i = 0; i < 20; i++) yield* enqueueJob(sql, { orgId: null, kind })
      const batches = yield* Effect.all(
        Array.from({ length: 4 }, () => claimJobs(sql, { kinds: [kind], batch: 20 })),
        { concurrency: "unbounded" },
      )
      const ids = batches.flat().map((j) => j.id)
      expect(ids.length).toBe(20)
      expect(new Set(ids).size).toBe(20)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("fatal → dead at once; a dead job blocks its key until requeued", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      const orderingKey = `${kind}:k`
      const first = yield* enqueueJob(sql, { orgId: null, kind, orderingKey, payload: { n: 1 } })
      yield* enqueueJob(sql, { orgId: null, kind, orderingKey, payload: { n: 2 } })
      let broken = true
      const ran: number[] = []
      const handler = (job: Job) => {
        const n = (job.payload as { n: number }).n
        return broken && n === 1
          ? Effect.fail(new JobFatal({ message: "bad request" }))
          : Effect.sync(() => ran.push(n))
      }
      yield* runJobsOnce({ [kind]: handler })
      yield* runJobsOnce({ [kind]: handler })
      expect(yield* statusOf(kind)).toEqual(["dead", "pending"])
      expect(ran).toEqual([])
      const [dead] = yield* listJobs(sql, { kind, status: "dead" })
      expect(dead?.lastError).toBe("bad request")

      broken = false
      expect(yield* requeueJob(sql, first as number)).toBe(true)
      yield* runJobsOnce({ [kind]: handler })
      yield* runJobsOnce({ [kind]: handler })
      expect(ran).toEqual([1, 2])
      expect(yield* statusOf(kind)).toEqual(["done", "done"])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("retries until max_attempts, then dead; defects count as failures", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      yield* enqueueJob(sql, { orgId: null, kind, maxAttempts: 3 })
      let calls = 0
      const handler = () =>
        Effect.suspend(() => {
          calls++
          return calls === 1
            ? Effect.die(new Error("kaboom"))
            : Effect.fail(new JobRetry({ message: `try ${calls}`, afterMs: 0 }))
        })
      // The defect retries with backoff; pull it forward to keep the test fast.
      yield* runJobsOnce({ [kind]: handler })
      yield* sql`UPDATE jobs SET run_after = now() WHERE kind = ${kind}`
      for (let i = 0; i < 4; i++) yield* runJobsOnce({ [kind]: handler })
      expect(calls).toBe(3)
      const [job] = yield* listJobs(sql, { kind })
      expect(job).toMatchObject({ status: "dead", attempts: 3, lastError: "try 3" })
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("an expired lease is reclaimed (a crashed worker's job runs again)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const kind = freshKind()
      yield* enqueueJob(sql, { orgId: null, kind })
      const [held] = yield* claimJobs(sql, { kinds: [kind], leaseMs: 1 })
      expect(held?.attempts).toBe(1)
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)))
      const [again] = yield* claimJobs(sql, { kinds: [kind] })
      expect(again?.id).toBe(held?.id)
      expect(again?.attempts).toBe(2)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it("backoff doubles from ~2s with jitter and caps at an hour", () => {
    expect(backoffMs(1, () => 1)).toBe(2_000)
    expect(backoffMs(1, () => 0)).toBe(1_000)
    expect(backoffMs(4, () => 1)).toBe(16_000)
    expect(backoffMs(40, () => 1)).toBe(3_600_000)
  })
})
