import { Duration, Effect, Schedule } from "effect"
import { registerJobHandler } from "../jobs"
import { AppRuntime } from "../runtime"
import { resetJobHandler } from "./reset"
import {
  FETCH_JOB,
  fetchJobHandler,
  PULL_JOB,
  pullJobHandler,
  RESET_JOB,
  reconcileOnce,
} from "./sync"
import { PUSH_JOB, pushJobHandler } from "./twoWay"

/**
 * Wires the sync machinery into the job worker, and runs the reconcile tick that
 * keeps every binding's pull on schedule (webhooks are the fast path; this is
 * what makes a missed or never-sent webhook converge anyway).
 */
registerJobHandler(PULL_JOB, pullJobHandler)
registerJobHandler(FETCH_JOB, fetchJobHandler)
registerJobHandler(PUSH_JOB, pushJobHandler)
registerJobHandler(RESET_JOB, resetJobHandler)

let started = false

/** Start the reconcile tick (idempotent). Called from index.ts. */
export const startIntegrationSync = (): void => {
  if (started) return
  started = true
  const intervalMs = Number(process.env.INTEGRATION_RECONCILE_TICK_MS ?? 60_000)
  AppRuntime.runFork(
    Effect.promise(() => reconcileOnce()).pipe(
      Effect.tapCause((cause) => Effect.logError("integration reconcile tick error", cause)),
      Effect.catchCause(() => Effect.void),
      Effect.repeat(Schedule.spaced(Duration.millis(intervalMs))),
    ),
  )
}
