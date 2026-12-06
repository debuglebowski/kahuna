import type { PgClient } from "@effect/sql-pg"
import { Effect, Schema } from "effect"
import type { Statement } from "effect/sql"
import { BlobStore, type BlobStoreApi } from "../blob/BlobStore"
import {
  completeJobByDedupeKey,
  enqueueJob,
  type Job,
  JobFatal,
  JobRetry,
  noteJobError,
} from "./jobs"

/**
 * SQL shared by everything that reads files or drops their bytes.
 *
 * A file's bytes live in `attachment_versions`; an `AttachmentRow` is the file
 * row (`a`) joined to its LATEST version (`v` = highest `n`, always live) plus the
 * count of live versions. Every attachment read selects
 * `${attachmentCols(sql)} FROM attachments a ${latestVersion(sql)}`; a mutation
 * wraps its `… RETURNING *` in `WITH a AS (…)` and selects the same way (the
 * outer SELECT sees `attachment_versions` as it was before the statement, which
 * is exactly what a file-row update wants).
 */

type Sql = PgClient.PgClient

export const attachmentCols = (sql: Sql) =>
  sql`a.*, v.n AS version, v.content_ref, v.mime_type, v.size_bytes,
    v.created_at AS version_created_at, v.created_by AS version_created_by,
    (SELECT COUNT(*)::int FROM attachment_versions c
     WHERE c.attachment_id = a.id AND c.archived_at IS NULL AND c.purged_at IS NULL) AS version_count`

export const latestVersion = (sql: Sql) =>
  sql`JOIN LATERAL (
    SELECT lv.n, lv.content_ref, lv.mime_type, lv.size_bytes, lv.created_at, lv.created_by
    FROM attachment_versions lv
    WHERE lv.attachment_id = a.id ORDER BY lv.n DESC LIMIT 1) v ON true`

/** `WITH a AS (<statement RETURNING *>) SELECT <attachment row>` — for an
 *  INSERT/UPDATE on `attachments` that must hand back full rows. */
export const returningAttachments = (sql: Sql, statement: Statement.Fragment) =>
  sql`WITH a AS (${statement}) SELECT ${attachmentCols(sql)} FROM a ${latestVersion(sql)}`

/**
 * Every blob key still holding bytes for the files matching `where` (a condition
 * on `a`, the attachments row) — all versions, not just the latest; purged
 * versions have none left. Call BEFORE deleting the rows.
 */
export const versionRefsWhere = (sql: Sql, where: Statement.Fragment) =>
  Effect.map(
    sql<{ readonly content_ref: string }>`
      SELECT v.content_ref FROM attachment_versions v
      JOIN attachments a ON a.id = v.attachment_id
      WHERE v.purged_at IS NULL AND ${where}`,
    (rows) => rows.map((r) => r.content_ref),
  )

// ── durable blob deletion ─────────────────────────────────────────────────────
//
// A byte-dropping path calls `enqueueBlobDeletions` INSIDE its transaction, then
// `flushBlobDeletions` with the same keys after commit. Each key is a
// `blob.delete` job (see `jobs.ts`); the flush deletes right away and marks the
// job done once the store confirmed, and anything left (store down, crash between
// commit and flush) is retried by the job worker via `blobDeleteHandler`. A
// rolled-back transaction rolls the enqueue back with it, so bytes are only ever
// deleted for a delete that actually committed.

export const BLOB_DELETE_JOB = "blob.delete"
/** A blob store outage can last; with the 1h backoff cap this is ~1 day of tries. */
export const BLOB_DELETE_MAX_ATTEMPTS = 30
export const blobDeleteDedupeKey = (ref: string) => `${BLOB_DELETE_JOB}:${ref}`

export const enqueueBlobDeletions = (sql: Sql, orgId: string | null, refs: ReadonlyArray<string>) =>
  Effect.forEach(
    refs,
    (ref) =>
      enqueueJob(sql, {
        orgId,
        kind: BLOB_DELETE_JOB,
        payload: { contentRef: ref },
        dedupeKey: blobDeleteDedupeKey(ref),
        maxAttempts: BLOB_DELETE_MAX_ATTEMPTS,
      }),
    { discard: true },
  )

/** Delete `refs` from the store now; complete each job that succeeded and note
 *  the error on each one that didn't (left for the worker). Never fails. */
export const flushBlobDeletions = (sql: Sql, blob: BlobStoreApi, refs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    let deleted = 0
    for (const ref of refs) {
      const ok = yield* blob.del(ref).pipe(
        Effect.as(true),
        Effect.catch((e) =>
          noteJobError(sql, blobDeleteDedupeKey(ref), e.message).pipe(Effect.as(false)),
        ),
      )
      if (ok) {
        yield* completeJobByDedupeKey(sql, blobDeleteDedupeKey(ref))
        deleted++
      }
    }
    return deleted
  }).pipe(Effect.catch(() => Effect.succeed(0)))

const BlobDeletePayload = Schema.Struct({ contentRef: Schema.String })

/** The `blob.delete` job: drop the bytes. Deleting a missing key is a no-op in
 *  every driver, so a re-run after a lease expiry is harmless. */
export const blobDeleteHandler = (job: Job) =>
  Effect.gen(function* () {
    const blob = yield* BlobStore
    const { contentRef } = yield* Schema.decodeUnknownEffect(BlobDeletePayload)(job.payload).pipe(
      Effect.mapError(() => new JobFatal({ message: "malformed blob.delete payload" })),
    )
    yield* blob.del(contentRef).pipe(Effect.mapError((e) => new JobRetry({ message: e.message })))
  })
