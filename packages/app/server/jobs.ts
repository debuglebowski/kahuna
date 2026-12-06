import { Duration, Effect, type ManagedRuntime, Schedule } from "effect"
import { BLOB_DELETE_JOB, blobDeleteHandler, type JobHandler, runJobsOnce } from "#engine"
import { AppRuntime } from "./runtime"

/**
 * The job worker: one in-process tick that drains the durable `jobs` queue
 * (`engine/services/jobs.ts`). Kinds are registered here — engine-owned ones
 * below, others (integrations) via `registerJobHandler` at module load.
 *
 * Correct with more than one replica: claims are `SKIP LOCKED`, leases recover a
 * crashed worker's jobs, and per-key ordering is enforced in the claim itself.
 */

type AppServices = ManagedRuntime.ManagedRuntime.Services<typeof AppRuntime>
export type AppJobHandler = JobHandler<AppServices>

const handlers: Record<string, AppJobHandler> = {
  [BLOB_DELETE_JOB]: blobDeleteHandler,
}

/** Register the handler for a job kind. A kind has exactly one handler. */
export const registerJobHandler = (kind: string, handler: AppJobHandler): void => {
  if (handlers[kind] && handlers[kind] !== handler)
    throw new Error(`job handler for "${kind}" registered twice`)
  handlers[kind] = handler
}

export const jobHandlers = (): Readonly<Record<string, AppJobHandler>> => handlers

/** Drain until a pass claims nothing (bounded), so a backlog clears in one tick. */
const tickOnce = Effect.gen(function* () {
  for (let pass = 0; pass < 50; pass++) {
    const { claimed } = yield* runJobsOnce(handlers)
    if (claimed === 0) return
  }
})

let started = false

/** Start the job worker tick (idempotent). Called from index.ts. */
export const startJobWorker = (): void => {
  if (started) return
  started = true
  const intervalMs = Number(process.env.JOB_TICK_INTERVAL_MS ?? 5_000)
  AppRuntime.runFork(
    tickOnce.pipe(
      Effect.tapCause((cause) => Effect.logError("job worker tick error", cause)),
      Effect.catchCause(() => Effect.void),
      Effect.repeat(Schedule.spaced(Duration.millis(intervalMs))),
    ),
  )
}
