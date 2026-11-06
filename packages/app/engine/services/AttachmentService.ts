import { randomUUID } from "node:crypto"
import { PgClient } from "@effect/sql-pg"
import { MAX_UPLOAD_BYTES } from "@kahunalabs/contract"
import { Context, Effect, Layer } from "effect"
import { BlobStore, bytesStream } from "../blob/BlobStore"
import type { Attachment, AttachmentVersion, Id } from "../domain/types"
import {
  AttachmentNotFound,
  AttachmentTooLarge,
  AttachmentVersionNotFound,
  AttachmentVersionRefused,
  FieldValidationError,
  RecordNotFound,
} from "../errors"
import {
  attachmentCols,
  enqueueBlobDeletions,
  flushBlobDeletions,
  latestVersion,
  returningAttachments,
  versionRefsWhere,
} from "./attachmentSql"
import { EventStore } from "./EventStore"
import * as fp from "./fileProperties"
import { type FilePropertyDef, ownerPayload, resolveFileProperty } from "./fileProperties"
import { OrgContext } from "./OrgContext"
import {
  type AttachmentRow,
  type AttachmentVersionRow,
  toAttachment,
  toAttachmentVersion,
} from "./rows"

/** Upload ceiling — defined once in the contract (the SPA checks it too). */
export { MAX_UPLOAD_BYTES }

/**
 * Pass `source` through, counting bytes; error the stream as soon as the count
 * passes `max`, so an over-cap body is cut off mid-transfer instead of being
 * stored and then rejected. `bytes()` is the running total — read it after the
 * put to size the row, or to tell "over the cap" from any other stream failure.
 */
const countingStream = (source: ReadableStream<Uint8Array>, max: number) => {
  let bytes = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  // A reader-driven wrapper, NOT `source.pipeThrough(new TransformStream(…))`:
  // under Bun (1.3.x), piping a request body that is read after an `await` throws
  // inside Bun's own pipe implementation — uncaught, and it took the server down
  // on the first upload. Node never shows it, so only a Bun run catches it.
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= source.getReader()
        const { done, value } = await reader.read()
        if (done) return controller.close()
        bytes += value.byteLength
        if (bytes > max) {
          controller.error(new Error(`upload exceeds ${max} bytes`))
          // Stop reading the client's body — nothing past the cap is consumed.
          await reader.cancel().catch(() => {})
          return
        }
        controller.enqueue(value)
      },
      cancel: (reason) => (reader ?? source).cancel(reason),
    },
    { highWaterMark: 0 },
  )
  return { stream, bytes: () => bytes }
}

/** Who owns the new file — exactly one, mirroring the `attachments_one_owner`
 *  CHECK. `recordId` = a record's file (with `fieldId`, the value of that file
 *  PROPERTY; without, a loose Files-panel file); `bucketId` = a dashboard widget's
 *  own file (`shared` decides whether org-scope lists may see it). */
export type UploadOwner =
  | { readonly recordId: Id; readonly fieldId?: Id | null }
  | { readonly bucketId: Id; readonly shared?: boolean }
  /** No owner yet: an upload for a record about to be created (see
   *  `fileProperties.claimStaged`). Uploader-only until claimed; swept after
   *  `STAGED_TTL_HOURS`. */
  | { readonly staged: true }

/** A file property's files, keyed `recordId → fieldId → files` (position order). */
export type FieldFilesIndex = ReadonlyMap<Id, ReadonlyMap<Id, ReadonlyArray<Attachment>>>

/** A new version of an existing record file. */
export interface AddVersionInput {
  readonly filename: string
  readonly mimeType?: string
  readonly note?: string
  readonly data: Uint8Array | ReadableStream<Uint8Array>
}

export interface UploadInput {
  readonly owner: UploadOwner
  readonly filename: string
  readonly mimeType?: string
  /** A stream is consumed straight into blob storage (the HTTP route passes the
   *  request body); bytes are for callers that already hold them. */
  readonly data: Uint8Array | ReadableStream<Uint8Array>
}

/** Exactly one scope: `recordId` (or `recordVersionId`, resolved to its lineage) = one
 *  record's files; `bucketId` = one widget's own files; `conceptId` = recent
 *  across its records; none = org-wide (which excludes private bucket files). */
export interface ListFilesFilter {
  readonly recordId?: string
  readonly recordVersionId?: string
  readonly bucketId?: string
  readonly conceptId?: string
  readonly includeArchived?: boolean
  readonly limit?: number
}

/**
 * Files (the binary side of the annotation substrate). Bytes go to the
 * BlobStore; metadata is an org-scoped `attachments` row owned by EITHER a record
 * lineage (like `annotations.subject_id`, so files survive re-publishes) OR a
 * dashboard-widget bucket (a file belonging to no record at all).
 * CRUD-with-audit-events (the AnnotationService pattern): each mutation appends
 * an `events` row on the attachment's own stream (subjectKind "attachment",
 * payload carrying the host record or bucket) for the activity feed / live-sync.
 */
export class AttachmentService extends Context.Service<AttachmentService>()(
  "engine/AttachmentService",
  {
    make: Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const events = yield* EventStore
      const blob = yield* BlobStore

      const fileProperty = (recordId: Id, fieldId: Id) =>
        resolveFileProperty(sql, recordId, fieldId)
      const nextPosition = (recordId: Id, fieldId: Id) => fp.nextPosition(sql, recordId, fieldId)
      const displace = (keep: Attachment) => fp.displace(sql, events, keep)
      const cols = attachmentCols(sql)
      const latest = latestVersion(sql)

      /** Who owns the upload, validated: a record must exist and be live (whole-
       *  record archive blocks new uploads, block-not-cascade); `?field=` must be a
       *  file property of it. A bucket is a client-minted uuid living in a
       *  dashboard body — there is no row to validate. */
      const resolveOwner = (owner: UploadOwner) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const recordId = "recordId" in owner ? owner.recordId : null
          const fieldId = "recordId" in owner ? (owner.fieldId ?? null) : null
          let field: FilePropertyDef | null = null
          if (recordId) {
            const row = yield* sql<{ readonly id: string }>`
            SELECT id FROM records
            WHERE id = ${recordId} AND org_id = ${orgId} AND archived_at IS NULL LIMIT 1`
            if (!row[0]) return yield* Effect.fail(new RecordNotFound({ recordId }))
            if (fieldId) field = yield* fileProperty(recordId, fieldId)
          }
          return { recordId, field }
        })

      /** Stream bytes to a FRESH blob key, enforcing the upload cap mid-stream.
       *  Holds no DB connection. A failed write leaves nothing behind. */
      const storeBytes = (data: Uint8Array | ReadableStream<Uint8Array>, mimeType?: string) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          if (data instanceof Uint8Array && data.length > MAX_UPLOAD_BYTES)
            return yield* Effect.fail(
              new AttachmentTooLarge({ sizeBytes: data.length, maxBytes: MAX_UPLOAD_BYTES }),
            )
          const key = `${orgId}/${randomUUID()}`
          const counted = countingStream(
            data instanceof Uint8Array ? bytesStream(data) : data,
            MAX_UPLOAD_BYTES,
          )
          yield* blob.put(key, counted.stream, mimeType).pipe(
            Effect.catch((e) =>
              // The driver already discards a failed write; `del` is belt and
              // braces for one that half-committed.
              Effect.andThen(
                Effect.ignore(blob.del(key)),
                Effect.fail<AttachmentTooLarge | typeof e>(
                  counted.bytes() > MAX_UPLOAD_BYTES
                    ? new AttachmentTooLarge({
                        sizeBytes: counted.bytes(),
                        maxBytes: MAX_UPLOAD_BYTES,
                      })
                    : e,
                ),
              ),
            ),
          )
          return { key, sizeBytes: counted.bytes() }
        })

      /**
       * Three steps, deliberately NOT one transaction: (1) validate the owner, so
       * a doomed upload is refused before a byte moves; (2) stream the bytes to
       * blob storage with no DB connection held — a 100 MB upload over a slow
       * link would otherwise pin a pooled connection (and an open transaction)
       * for minutes; (3) the row, events and single-file displacement in one
       * short transaction, re-validating the owner (it may have been archived
       * meanwhile). A failure after (2) deletes the blob, so nothing is orphaned.
       */
      const upload = (input: UploadInput) =>
        Effect.gen(function* () {
          const { orgId, actor } = yield* OrgContext
          const tooLarge = (sizeBytes: number) =>
            Effect.fail(new AttachmentTooLarge({ sizeBytes, maxBytes: MAX_UPLOAD_BYTES }))
          if (input.data instanceof Uint8Array && input.data.length > MAX_UPLOAD_BYTES)
            return yield* tooLarge(input.data.length)
          yield* resolveOwner(input.owner)
          const { key, sizeBytes } = yield* storeBytes(input.data, input.mimeType)

          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const { recordId, field } = yield* resolveOwner(input.owner)
                const bucketId = "bucketId" in input.owner ? input.owner.bucketId : null
                const shared = "bucketId" in input.owner ? (input.owner.shared ?? true) : true
                const position = field ? yield* nextPosition(recordId!, field.id) : 0
                const staged = "staged" in input.owner
                const stagedUntil = staged
                  ? sql`now() + make_interval(hours => ${fp.STAGED_TTL_HOURS})`
                  : sql`NULL`
                const inserted = yield* sql<{ readonly id: string }>`
                INSERT INTO attachments (org_id, record_id, bucket_id, bucket_shared, field_id, position, staged_until, filename, created_by)
                VALUES (${orgId}, ${recordId}, ${bucketId}, ${shared}, ${field?.id ?? null}, ${position}, ${stagedUntil}, ${input.filename}, ${actor})
                RETURNING id`
                yield* sql`
                INSERT INTO attachment_versions (org_id, attachment_id, n, content_ref, filename, mime_type, size_bytes, created_by)
                VALUES (${orgId}, ${inserted[0]!.id}, 1, ${key}, ${input.filename}, ${input.mimeType ?? null}, ${sizeBytes}, ${actor})`
                const attachment = toAttachment(yield* load(inserted[0]!.id))
                // A staged upload has no subject yet; its AttachmentAdded is emitted
                // when a create claims it (fileProperties.claimStaged).
                if (staged) return attachment
                yield* events.append({
                  subjectKind: "attachment",
                  subjectId: attachment.id,
                  eventType: "AttachmentAdded",
                  payload: {
                    _tag: "AttachmentAdded",
                    attachmentId: attachment.id,
                    filename: attachment.filename,
                    ...ownerPayload(attachment),
                  },
                })
                // A single-file property holds ONE live file: the new upload replaces
                // the old, which is archived (soft, restorable) rather than lost.
                if (field && !field.multiple) yield* displace(attachment)
                return attachment
              }),
            )
            .pipe(Effect.onError(() => Effect.ignore(blob.del(key))))
        })

      const list = (filter: ListFilesFilter = {}) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          // A widget may key by a record version row — resolve it to the lineage. A
          // dangling id reads as empty, not an error (the host may be purged).
          let recordId = filter.recordId
          if (!recordId && filter.recordVersionId) {
            const rows = yield* sql<{ readonly record_id: string }>`
            SELECT record_id FROM record_versions WHERE id = ${filter.recordVersionId} AND org_id = ${orgId} LIMIT 1`
            if (!rows[0]) return [] as Attachment[]
            recordId = rows[0].record_id
          }
          const liveOnly = filter.includeArchived ? sql`` : sql` AND a.archived_at IS NULL`
          const limit = Math.min(filter.limit ?? 500, 2000)
          const rows = recordId
            ? yield* sql<AttachmentRow>`
              SELECT ${cols} FROM attachments a ${latest}
              WHERE a.org_id = ${orgId} AND a.record_id = ${recordId}${liveOnly}
              ORDER BY a.id DESC LIMIT ${limit}`
            : filter.bucketId
              ? // A widget's own bucket — the only scope that lists private files.
                yield* sql<AttachmentRow>`
                SELECT ${cols} FROM attachments a ${latest}
                WHERE a.org_id = ${orgId} AND a.bucket_id = ${filter.bucketId}${liveOnly}
                ORDER BY a.id DESC LIMIT ${limit}`
              : filter.conceptId
                ? // The records JOIN excludes bucket files for free (record_id IS NULL).
                  yield* sql<AttachmentRow>`
                  SELECT ${cols} FROM attachments a ${latest}
                  JOIN records it ON it.id = a.record_id
                  WHERE a.org_id = ${orgId} AND it.concept_id = ${filter.conceptId}${liveOnly}
                  ORDER BY a.id DESC LIMIT ${limit}`
                : // Org-wide: every record file, plus only the SHARED bucket files.
                  // Private buckets are visible solely through their own widget.
                  yield* sql<AttachmentRow>`
                  SELECT ${cols} FROM attachments a ${latest}
                  WHERE a.org_id = ${orgId}
                    AND (a.bucket_id IS NULL OR a.bucket_shared)
                    AND a.staged_until IS NULL${liveOnly}
                  ORDER BY a.id DESC LIMIT ${limit}`
          return rows.map(toAttachment)
        })

      /** Private bucket files and STAGED uploads belong to their uploader alone:
       *  invisible (not forbidden — no existence oracle) to anyone else holding
       *  the id. Record files and shared buckets are member-reachable. */
      const hiddenFrom = (row: AttachmentRow, actor: string): boolean =>
        row.created_by !== actor &&
        ((!!row.bucket_id && !row.bucket_shared) || row.staged_until !== null)

      const load = (attachmentId: Id) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const rows = yield* sql<AttachmentRow>`
          SELECT ${cols} FROM attachments a ${latest}
          WHERE a.id = ${attachmentId} AND a.org_id = ${orgId} LIMIT 1`
          const row = rows[0]
          if (!row) return yield* Effect.fail(new AttachmentNotFound({ attachmentId }))
          return row
        })

      // Archived files stay downloadable (visible under "show archived").
      //
      // A PRIVATE bucket file (bucket_shared = false) is deliberately excluded
      // from org-scope `list`, so it must not be fetchable org-wide here either —
      // otherwise the flag only hides files from the UI while the bytes stay one
      // request away for anyone holding the id. Its uploader keeps access (they
      // reach it through the owning widget, which is the one scope that lists
      // private files). Record files and shared buckets are unaffected.
      const download = (attachmentId: Id) =>
        Effect.gen(function* () {
          const { actor } = yield* OrgContext
          const row = yield* load(attachmentId)
          if (hiddenFrom(row, actor)) {
            return yield* Effect.fail(new AttachmentNotFound({ attachmentId }))
          }
          const attachment = toAttachment(row)
          const body = yield* blob.get(attachment.contentRef)
          return { attachment, body } as {
            attachment: Attachment
            body: ReadableStream<Uint8Array>
          }
        })

      /** Metadata for one attachment, without fetching the blob — for resolving an
       *  `@` mention of a file to a label and a route. Applies `download`'s
       *  private-bucket rule; the CONCEPT-level read gate is the caller's job (an
       *  attachment carries no concept column, so it goes via its host lineage —
       *  the `listFiles` pattern). */
      const get = (attachmentId: Id) =>
        Effect.gen(function* () {
          const { actor } = yield* OrgContext
          const row = yield* load(attachmentId)
          if (hiddenFrom(row, actor)) {
            return yield* Effect.fail(new AttachmentNotFound({ attachmentId }))
          }
          return toAttachment(row)
        })

      const flipArchive = (attachmentId: Id, archived: boolean, eventType: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId } = yield* OrgContext
            const before = toAttachment(yield* load(attachmentId))
            if (archived) yield* fp.assertNotLastRequired(sql, before)
            const archivedAt = archived ? sql`now()` : sql`NULL`
            const rows = yield* sql<AttachmentRow>`${returningAttachments(
              sql,
              sql`UPDATE attachments SET archived_at = ${archivedAt}
                WHERE org_id = ${orgId} AND id = ${attachmentId} RETURNING *`,
            )}`
            const attachment = toAttachment(rows[0]!)
            yield* events.append({
              subjectKind: "attachment",
              subjectId: attachment.id,
              eventType,
              payload: {
                _tag: eventType as "AttachmentArchived" | "AttachmentRestored",
                attachmentId: attachment.id,
                filename: attachment.filename,
                ...ownerPayload(attachment),
              },
            })
            // Restoring into a single-file property brings it back AS the value —
            // the inverse of the replace that archived it — so the current one
            // is archived in turn. A property since archived/purged is left alone.
            if (!archived && attachment.recordId && attachment.fieldId) {
              const single = yield* sql<{ readonly id: string }>`
                SELECT id FROM fields
                WHERE org_id = ${orgId} AND id = ${attachment.fieldId} AND archived_at IS NULL
                  AND kind = 'file' AND COALESCE((config->>'multiple')::boolean, false) = false
                LIMIT 1`
              if (single[0]) yield* displace(attachment)
            }
            return attachment
          }),
        )

      const archive = (attachmentId: Id) => flipArchive(attachmentId, true, "AttachmentArchived")
      const restore = (attachmentId: Id) => flipArchive(attachmentId, false, "AttachmentRestored")

      /** Hard delete: the row and EVERY version's bytes go; the event tombstone
       *  stays as history. Blob keys are queued in the transaction and deleted
       *  after commit (attachmentSql.ts — retried until the store confirms). */
      const purge = (attachmentId: Id) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const { orgId } = yield* OrgContext
              const row = yield* load(attachmentId)
              yield* fp.assertNotLastRequired(sql, toAttachment(row))
              const refs = yield* versionRefsWhere(sql, sql`a.id = ${attachmentId}`)
              yield* enqueueBlobDeletions(sql, orgId, refs)
              yield* sql`DELETE FROM attachments WHERE org_id = ${orgId} AND id = ${attachmentId}`
              const attachment = toAttachment(row)
              yield* events.append({
                subjectKind: "attachment",
                subjectId: attachment.id,
                eventType: "AttachmentPurged",
                payload: {
                  _tag: "AttachmentPurged",
                  attachmentId: attachment.id,
                  filename: attachment.filename,
                  ...ownerPayload(attachment),
                },
              })
              return { attachment, refs }
            }),
          )
          .pipe(
            Effect.tap(({ refs }) => flushBlobDeletions(sql, blob, refs)),
            Effect.map(({ attachment }) => attachment),
          )

      /**
       * Purge a whole widget bucket — every row (archived included), one txn, one
       * tombstone each. Called when a Files widget or its dashboard is deleted and
       * the user chooses to discard the files; a no-op empty bucket is fine.
       * Blobs are swept after commit, best-effort, like {@link purge}.
       */
      const purgeBucket = (bucketId: Id) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const { orgId } = yield* OrgContext
              const rows = yield* sql<AttachmentRow>`
              SELECT ${cols} FROM attachments a ${latest}
              WHERE a.org_id = ${orgId} AND a.bucket_id = ${bucketId} FOR UPDATE OF a`
              const refs = yield* versionRefsWhere(
                sql,
                sql`a.org_id = ${orgId} AND a.bucket_id = ${bucketId}`,
              )
              yield* enqueueBlobDeletions(sql, orgId, refs)
              yield* sql`DELETE FROM attachments WHERE org_id = ${orgId} AND bucket_id = ${bucketId}`
              const purged = rows.map(toAttachment)
              for (const attachment of purged) {
                yield* events.append({
                  subjectKind: "attachment",
                  subjectId: attachment.id,
                  eventType: "AttachmentPurged",
                  payload: {
                    _tag: "AttachmentPurged",
                    attachmentId: attachment.id,
                    filename: attachment.filename,
                    bucketId,
                  },
                })
              }
              return { purged, refs }
            }),
          )
          .pipe(
            Effect.tap(({ refs }) => flushBlobDeletions(sql, blob, refs)),
            Effect.map(({ purged }) => purged),
          )

      /**
       * Re-stamp a whole bucket's sharing flag. `bucket_shared` lives on each row
       * (set at upload from the widget's setting), so flipping the widget's toggle
       * has to reconcile the files already in the bucket — otherwise a bucket the
       * user just marked private keeps listing its existing files org-wide, which
       * is exactly the guarantee the setting makes. Returns the affected rows; an
       * empty bucket is a no-op.
       */
      const setBucketShared = (bucketId: Id, shared: boolean) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId } = yield* OrgContext
            const rows = yield* sql<AttachmentRow>`${returningAttachments(
              sql,
              sql`UPDATE attachments SET bucket_shared = ${shared}
                WHERE org_id = ${orgId} AND bucket_id = ${bucketId} AND bucket_shared <> ${shared}
                RETURNING *`,
            )}`
            return rows.map(toAttachment)
          }),
        )

      /**
       * Move a RECORD file into a file property of the same record, out of one
       * (`fieldId` null → a loose Files-panel file), or between two. Bytes and
       * ownership never change — only which property presents the file. Moving
       * into a single-file property replaces its current value (archived).
       */
      const move = (attachmentId: Id, fieldId: Id | null) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId } = yield* OrgContext
            const row = yield* load(attachmentId)
            const current = toAttachment(row)
            if (!current.recordId)
              return yield* Effect.fail(
                new FieldValidationError({
                  message: "only a record's file can be a property value",
                }),
              )
            if (current.fieldId === fieldId) return current
            // Leaving a required property must not empty it.
            yield* fp.assertNotLastRequired(sql, current)
            const field = fieldId ? yield* fileProperty(current.recordId, fieldId) : null
            const position = field ? yield* nextPosition(current.recordId, field.id) : 0
            const rows = yield* sql<AttachmentRow>`${returningAttachments(
              sql,
              sql`UPDATE attachments SET field_id = ${field?.id ?? null}, position = ${position}
                WHERE org_id = ${orgId} AND id = ${attachmentId} RETURNING *`,
            )}`
            const moved = toAttachment(rows[0]!)
            yield* events.append({
              subjectKind: "attachment",
              subjectId: moved.id,
              eventType: "AttachmentMoved",
              payload: {
                _tag: "AttachmentMoved",
                attachmentId: moved.id,
                filename: moved.filename,
                subjectId: current.recordId,
                fieldId: moved.fieldId,
                fromFieldId: current.fieldId,
              },
            })
            if (field && !field.multiple && !moved.archivedAt) yield* displace(moved)
            return moved
          }),
        )

      /**
       * Set the display order of one property's files on one record. `ids` come
       * first, in the given order; any live file the caller didn't list (a
       * concurrent upload its view hadn't seen yet) keeps its relative order after
       * them, rather than failing the whole reorder. An id that is not a file of
       * this property is refused. Presentation only — no event, like field reorder.
       */
      const reorder = (recordId: Id, fieldId: Id, ids: ReadonlyArray<Id>) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId } = yield* OrgContext
            const rows = yield* sql<{ readonly id: string }>`
              SELECT id FROM attachments
              WHERE org_id = ${orgId} AND record_id = ${recordId} AND field_id = ${fieldId}
              ORDER BY position ASC, id ASC`
            const byId = new Map(rows.map((r) => [r.id, r] as const))
            for (const id of ids) {
              if (!byId.has(id))
                return yield* Effect.fail(new AttachmentNotFound({ attachmentId: id }))
            }
            const listed = new Set(ids)
            const order = [
              ...new Set(ids),
              ...rows.map((r) => r.id).filter((id) => !listed.has(id)),
            ]
            yield* Effect.forEach(
              order,
              (id, i) =>
                sql`UPDATE attachments SET position = ${i} WHERE org_id = ${orgId} AND id = ${id}`,
              { discard: true },
            )
            const out = yield* sql<AttachmentRow>`
              SELECT ${cols} FROM attachments a ${latest}
              WHERE a.org_id = ${orgId} AND a.record_id = ${recordId} AND a.field_id = ${fieldId}
              ORDER BY a.position ASC, a.id ASC`
            return out.map(toAttachment)
          }),
        )

      /**
       * Live property files for a set of records — the read-time value of every
       * file property on them, `recordId → fieldId → files` in position order.
       * Either a concept (one query for a whole `listRecords`, never N+1) or an
       * explicit record list. Loose files and archived files are not values.
       */
      const fieldFiles = (
        scope: { readonly conceptId: Id } | { readonly recordIds: ReadonlyArray<Id> },
      ) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const rows =
            "conceptId" in scope
              ? yield* sql<AttachmentRow>`
                SELECT ${cols} FROM attachments a ${latest}
                JOIN records r ON r.id = a.record_id AND r.org_id = a.org_id
                WHERE a.org_id = ${orgId} AND r.concept_id = ${scope.conceptId}
                  AND a.field_id IS NOT NULL AND a.archived_at IS NULL
                ORDER BY a.position ASC, a.id ASC`
              : scope.recordIds.length === 0
                ? []
                : yield* sql<AttachmentRow>`
                SELECT ${cols} FROM attachments a ${latest}
                WHERE a.org_id = ${orgId} AND ${sql.in("a.record_id", scope.recordIds)}
                  AND a.field_id IS NOT NULL AND a.archived_at IS NULL
                ORDER BY a.position ASC, a.id ASC`
          const index = new Map<Id, Map<Id, Attachment[]>>()
          for (const row of rows) {
            const a = toAttachment(row)
            let byField = index.get(a.recordId!)
            if (!byField) {
              byField = new Map()
              index.set(a.recordId!, byField)
            }
            const list = byField.get(a.fieldId!)
            if (list) list.push(a)
            else byField.set(a.fieldId!, [a])
          }
          return index as FieldFilesIndex
        })

      // ── versions (record files only) ─────────────────────────────────────────

      const versionPayload = (a: Attachment) => ({
        attachmentId: a.id,
        filename: a.filename,
        ...(a.recordId ? { subjectId: a.recordId } : {}),
        ...(a.fieldId ? { fieldId: a.fieldId } : {}),
      })

      /** Lock the file row for a version change and check it takes one: a live
       *  record file on a live record. Widget (bucket) files and staged uploads
       *  have no versions; an archived file must be restored first. */
      const lockVersionable = (attachmentId: Id) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const locked = yield* sql<{ readonly id: string }>`
            SELECT id FROM attachments WHERE org_id = ${orgId} AND id = ${attachmentId} FOR UPDATE`
          if (!locked[0]) return yield* Effect.fail(new AttachmentNotFound({ attachmentId }))
          const attachment = toAttachment(yield* load(attachmentId))
          const refuse = (message: string) =>
            Effect.fail(new AttachmentVersionRefused({ attachmentId, message }))
          if (!attachment.recordId || attachment.stagedUntil)
            return yield* refuse("only a record's files have versions")
          if (attachment.archivedAt) return yield* refuse("restore the file first")
          const live = yield* sql<{ readonly id: string }>`
            SELECT id FROM records
            WHERE id = ${attachment.recordId} AND org_id = ${orgId} AND archived_at IS NULL LIMIT 1`
          if (!live[0])
            return yield* Effect.fail(new RecordNotFound({ recordId: attachment.recordId }))
          return attachment
        })

      const loadVersion = (attachmentId: Id, n: number) =>
        Effect.gen(function* () {
          const { orgId } = yield* OrgContext
          const rows = yield* sql<AttachmentVersionRow>`
            SELECT * FROM attachment_versions
            WHERE org_id = ${orgId} AND attachment_id = ${attachmentId} AND n = ${n} LIMIT 1`
          if (!rows[0])
            return yield* Effect.fail(new AttachmentVersionNotFound({ attachmentId, n }))
          return toAttachmentVersion(rows[0])
        })

      /** Append the next version (max + 1) under the file's row lock. */
      const appendVersion = (
        attachment: Attachment,
        v: {
          readonly key: string
          readonly filename: string
          readonly mimeType: string | null
          readonly sizeBytes: number | null
          readonly note: string | null
          readonly restoredFrom: number | null
        },
      ) =>
        Effect.gen(function* () {
          const { orgId, actor } = yield* OrgContext
          const rows = yield* sql<AttachmentVersionRow>`
            INSERT INTO attachment_versions (org_id, attachment_id, n, content_ref, filename, mime_type, size_bytes, note, restored_from, created_by)
            SELECT ${orgId}, ${attachment.id}, COALESCE(MAX(n), 0) + 1, ${v.key}, ${v.filename}, ${v.mimeType}, ${v.sizeBytes}, ${v.note}, ${v.restoredFrom}, ${actor}
            FROM attachment_versions WHERE attachment_id = ${attachment.id}
            RETURNING *`
          const version = toAttachmentVersion(rows[0]!)
          yield* events.append({
            subjectKind: "attachment",
            subjectId: attachment.id,
            eventType: "AttachmentVersionAdded",
            payload: {
              _tag: "AttachmentVersionAdded",
              ...versionPayload(attachment),
              n: version.n,
              versionFilename: version.filename,
              ...(version.note ? { note: version.note } : {}),
              ...(version.restoredFrom != null ? { restoredFrom: version.restoredFrom } : {}),
            },
          })
          return { attachment: toAttachment(yield* load(attachment.id)), version }
        })

      /**
       * Upload a new version of a record file. Same three steps as `upload`:
       * refuse a doomed request before a byte moves, stream to a fresh key with no
       * connection held, then the row + event in one short transaction under the
       * file's row lock (so two concurrent uploads get distinct numbers). The file
       * keeps its name; the version remembers the name it was uploaded under.
       */
      const addVersion = (attachmentId: Id, input: AddVersionInput) =>
        Effect.gen(function* () {
          yield* sql.withTransaction(lockVersionable(attachmentId))
          const { key, sizeBytes } = yield* storeBytes(input.data, input.mimeType)
          const note = input.note?.trim() || null
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const attachment = yield* lockVersionable(attachmentId)
                return yield* appendVersion(attachment, {
                  key,
                  filename: input.filename,
                  mimeType: input.mimeType ?? null,
                  sizeBytes,
                  note,
                  restoredFrom: null,
                })
              }),
            )
            .pipe(Effect.onError(() => Effect.ignore(blob.del(key))))
        })

      /**
       * Make an older version the latest again — as a NEW version, so history is
       * never rewritten. The bytes are COPIED to a fresh key: every version owns
       * its blob, so deleting one never has to ask who else points at it.
       */
      const restoreVersionAsLatest = (attachmentId: Id, n: number) =>
        Effect.gen(function* () {
          const source = yield* sql.withTransaction(
            Effect.gen(function* () {
              const attachment = yield* lockVersionable(attachmentId)
              const v = yield* loadVersion(attachmentId, n)
              if (v.purgedAt || v.archivedAt)
                return yield* Effect.fail(
                  new AttachmentVersionRefused({
                    attachmentId,
                    message: `version ${n} is ${v.purgedAt ? "deleted" : "archived — restore it first"}`,
                  }),
                )
              if (v.n === attachment.version)
                return yield* Effect.fail(
                  new AttachmentVersionRefused({
                    attachmentId,
                    message: `version ${n} is already the latest`,
                  }),
                )
              return v
            }),
          )
          const body = yield* blob.get(source.contentRef)
          const { key, sizeBytes } = yield* storeBytes(body, source.mimeType ?? undefined)
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const attachment = yield* lockVersionable(attachmentId)
                return yield* appendVersion(attachment, {
                  key,
                  filename: source.filename,
                  mimeType: source.mimeType,
                  sizeBytes,
                  note: null,
                  restoredFrom: source.n,
                })
              }),
            )
            .pipe(Effect.onError(() => Effect.ignore(blob.del(key))))
        })

      /** Every version of a file, newest first — archived and deleted
       *  (tombstone) ones included; the client decides what to show. */
      const listVersions = (attachmentId: Id) =>
        Effect.gen(function* () {
          const { orgId, actor } = yield* OrgContext
          const row = yield* load(attachmentId)
          if (hiddenFrom(row, actor))
            return yield* Effect.fail(new AttachmentNotFound({ attachmentId }))
          const rows = yield* sql<AttachmentVersionRow>`
            SELECT * FROM attachment_versions
            WHERE org_id = ${orgId} AND attachment_id = ${attachmentId}
            ORDER BY n DESC`
          return rows.map(toAttachmentVersion)
        })

      /** One version's bytes. Archived versions stay downloadable (like archived
       *  files); a deleted one is gone. */
      const downloadVersion = (attachmentId: Id, n: number) =>
        Effect.gen(function* () {
          const { actor } = yield* OrgContext
          const row = yield* load(attachmentId)
          if (hiddenFrom(row, actor))
            return yield* Effect.fail(new AttachmentNotFound({ attachmentId }))
          const version = yield* loadVersion(attachmentId, n)
          if (version.purgedAt)
            return yield* Effect.fail(new AttachmentVersionNotFound({ attachmentId, n }))
          const body = yield* blob.get(version.contentRef)
          return { attachment: toAttachment(row), version, body } as {
            attachment: Attachment
            version: AttachmentVersion
            body: ReadableStream<Uint8Array>
          }
        })

      type VersionChange = "archive" | "restore" | "purge"
      const VERSION_EVENT = {
        archive: "AttachmentVersionArchived",
        restore: "AttachmentVersionRestored",
        purge: "AttachmentVersionPurged",
      } as const

      /**
       * Per-version lifecycle, the same two steps as a file: archive (hidden,
       * bytes kept) → restore, or → delete (bytes gone; the row stays as a
       * tombstone so numbers never shift). The latest version is never archived or
       * deleted on its own — restore an older one as latest first.
       */
      const changeVersion = (attachmentId: Id, n: number, change: VersionChange) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const { orgId, actor } = yield* OrgContext
              const attachment = yield* lockVersionable(attachmentId)
              const v = yield* loadVersion(attachmentId, n)
              const refuse = (message: string) =>
                Effect.fail(new AttachmentVersionRefused({ attachmentId, message }))
              if (v.purgedAt) return yield* refuse(`version ${n} is deleted`)
              if (change === "archive") {
                if (v.n === attachment.version)
                  return yield* refuse("the latest version can't be archived")
                if (v.archivedAt) return yield* refuse(`version ${n} is already archived`)
                yield* sql`
                  UPDATE attachment_versions SET archived_at = now(), archived_by = ${actor}
                  WHERE org_id = ${orgId} AND id = ${v.id}`
              } else if (change === "restore") {
                if (!v.archivedAt) return yield* refuse(`version ${n} is not archived`)
                yield* sql`
                  UPDATE attachment_versions SET archived_at = NULL, archived_by = NULL
                  WHERE org_id = ${orgId} AND id = ${v.id}`
              } else {
                if (!v.archivedAt) return yield* refuse("archive the version before deleting it")
                yield* enqueueBlobDeletions(sql, orgId, [v.contentRef])
                yield* sql`
                  UPDATE attachment_versions SET purged_at = now(), purged_by = ${actor}
                  WHERE org_id = ${orgId} AND id = ${v.id}`
              }
              const eventType = VERSION_EVENT[change]
              yield* events.append({
                subjectKind: "attachment",
                subjectId: attachment.id,
                eventType,
                payload: { _tag: eventType, ...versionPayload(attachment), n },
              })
              return {
                attachment: toAttachment(yield* load(attachmentId)),
                version: yield* loadVersion(attachmentId, n),
              }
            }),
          )
          .pipe(
            Effect.tap(({ version }) =>
              change === "purge"
                ? flushBlobDeletions(sql, blob, [version.contentRef])
                : Effect.void,
            ),
          )

      const archiveVersion = (attachmentId: Id, n: number) =>
        changeVersion(attachmentId, n, "archive")
      const restoreVersion = (attachmentId: Id, n: number) =>
        changeVersion(attachmentId, n, "restore")
      const purgeVersion = (attachmentId: Id, n: number) => changeVersion(attachmentId, n, "purge")

      return {
        upload,
        addVersion,
        restoreVersionAsLatest,
        listVersions,
        downloadVersion,
        archiveVersion,
        restoreVersion,
        purgeVersion,
        move,
        reorder,
        fieldFiles,
        list,
        get,
        download,
        archive,
        restore,
        purge,
        purgeBucket,
        setBucketShared,
      } as const
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide([EventStore.layer]))
}

/**
 * Remove STAGED uploads no create claimed before `staged_until` — rows and
 * blobs, across every org (a maintenance sweep, so no OrgContext). Rows go in
 * one transaction with their keys queued; blobs after commit, like `purge`. No event: a staged file never had a
 * subject, so there is no feed it ever appeared in. Returns the count removed.
 *
 * Compares against the DATABASE clock by default — the same clock that set
 * `staged_until` (`now() + STAGED_TTL_HOURS` on upload). Using the app's clock
 * here mixed two clocks: any skew between server and Postgres (e.g. a DB
 * container whose clock lagged after a host sleep) swept still-valid uploads.
 * `now` is an explicit override only.
 */
export const sweepExpiredStaged = (now?: Date) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const blob = yield* BlobStore
    const expired = sql`a.staged_until IS NOT NULL AND a.staged_until < ${now ?? sql`now()`}`
    const { count, refs } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const refs = yield* versionRefsWhere(sql, expired)
        yield* enqueueBlobDeletions(sql, null, refs)
        const rows = yield* sql<{ readonly id: string }>`
          DELETE FROM attachments a WHERE ${expired} RETURNING a.id`
        return { count: rows.length, refs }
      }),
    )
    yield* flushBlobDeletions(sql, blob, refs)
    return count
  })
