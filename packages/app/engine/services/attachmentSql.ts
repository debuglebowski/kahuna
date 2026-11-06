import { PgClient } from "@effect/sql-pg"
import { Effect } from "effect"
import type { Statement } from "effect/sql"
import { BlobStore, type BlobStoreApi } from "../blob/BlobStore"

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
// `flushBlobDeletions` with the same keys after commit. The queue row goes only
// once the store confirmed the delete; anything left (store down, crash between
// commit and flush) is retried by `drainBlobDeletions` from the retention tick.
// A rolled-back transaction rolls the enqueue back with it, so bytes are only
// ever deleted for a delete that actually committed.

export const enqueueBlobDeletions = (
  sql: Sql,
  orgId: string | null,
  refs: ReadonlyArray<string>,
) =>
  refs.length === 0
    ? Effect.void
    : Effect.forEach(
        refs,
        (ref) => sql`
          INSERT INTO blob_deletions (content_ref, org_id) VALUES (${ref}, ${orgId})
          ON CONFLICT (content_ref) DO NOTHING`,
        { discard: true },
      )

/** Delete `refs` from the store now; dequeue each one that succeeded and record
 *  the error on each one that didn't (left for the drain). Never fails. */
export const flushBlobDeletions = (sql: Sql, blob: BlobStoreApi, refs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    let deleted = 0
    for (const ref of refs) {
      const ok = yield* blob.del(ref).pipe(
        Effect.as(true),
        Effect.catch((e) =>
          sql`
            UPDATE blob_deletions SET attempts = attempts + 1, last_error = ${e.message}
            WHERE content_ref = ${ref}`.pipe(Effect.as(false)),
        ),
      )
      if (ok) {
        yield* sql`DELETE FROM blob_deletions WHERE content_ref = ${ref}`
        deleted++
      }
    }
    return deleted
  }).pipe(Effect.catch(() => Effect.succeed(0)))

/** Retry whatever is still queued, oldest first, `batch` at a time. Across all
 *  orgs (a maintenance sweep). Returns how many were deleted. */
export const drainBlobDeletions = (batch = 500) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const blob = yield* BlobStore
    const rows = yield* sql<{ readonly content_ref: string }>`
      SELECT content_ref FROM blob_deletions ORDER BY enqueued_at LIMIT ${batch}`
    return yield* flushBlobDeletions(
      sql,
      blob,
      rows.map((r) => r.content_ref),
    )
  })
