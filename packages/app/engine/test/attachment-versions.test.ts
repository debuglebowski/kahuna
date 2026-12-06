import { PgClient } from "@effect/sql-pg"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { BlobError, BlobStore, collectBytes } from "../blob/BlobStore"
import { AttachmentService } from "../services/AttachmentService"
import {
  blobDeleteDedupeKey,
  blobDeleteHandler,
  enqueueBlobDeletions,
  flushBlobDeletions,
} from "../services/attachmentSql"
import { ConceptService } from "../services/ConceptService"
import { EventStore } from "../services/EventStore"
import { listJobs } from "../services/jobs"
import { RecordService } from "../services/RecordService"
import { newOrgId, testLayer } from "./harness"

const seedRecord = Effect.gen(function* () {
  yield* (yield* ConceptService).create({ name: "Vendor" })
  return yield* (yield* RecordService).create({ conceptName: "Vendor", fields: {} })
})

const text = (s: string) => new TextEncoder().encode(s)
const read = (body: ReadableStream<Uint8Array>) =>
  Effect.promise(() => collectBytes(body)).pipe(Effect.map((b) => new TextDecoder().decode(b)))

const versionBytes = (id: string, n: number) =>
  Effect.flatMap(AttachmentService, (a) => a.downloadVersion(id, n)).pipe(
    Effect.flatMap(({ body }) => read(body)),
  )

/** Does the store still hold `key`? */
const stored = (key: string) =>
  Effect.flatMap(BlobStore, (b) => b.get(key)).pipe(
    Effect.flatMap((body) => Effect.promise(() => body.cancel())),
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  )

/** A record file with three versions: v1 "one", v2 "two", v3 "three". */
const seedFile = Effect.gen(function* () {
  const record = yield* seedRecord
  const attachments = yield* AttachmentService
  const file = yield* attachments.upload({
    owner: { recordId: record.recordId },
    filename: "Contract.pdf",
    mimeType: "application/pdf",
    data: text("one"),
  })
  yield* attachments.addVersion(file.id, {
    filename: "Contract-signed.pdf",
    mimeType: "application/pdf",
    note: "Signed by vendor",
    data: text("two"),
  })
  yield* attachments.addVersion(file.id, { filename: "Contract v3.pdf", data: text("three") })
  return { record, file }
})

describe("attachment versions", () => {
  it.effect("a new upload is v1; new versions keep the file's identity and name", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const { record, file } = yield* seedFile
      expect(file.version).toBe(1)

      const [listed] = yield* attachments.list({ recordId: record.recordId })
      expect(listed?.id).toBe(file.id)
      expect(listed?.filename).toBe("Contract.pdf")
      expect(listed?.version).toBe(3)
      expect(listed?.versionCount).toBe(3)
      expect(listed?.sizeBytes).toBe(5)

      // The file's own download is the latest version.
      const { body } = yield* attachments.download(file.id)
      expect(yield* read(body)).toBe("three")

      const versions = yield* attachments.listVersions(file.id)
      expect(versions.map((v) => v.n)).toEqual([3, 2, 1])
      expect(versions.map((v) => v.filename)).toEqual([
        "Contract v3.pdf",
        "Contract-signed.pdf",
        "Contract.pdf",
      ])
      expect(versions[1]?.note).toBe("Signed by vendor")
      expect(new Set(versions.map((v) => v.contentRef)).size).toBe(3)
      expect(yield* versionBytes(file.id, 1)).toBe("one")
      expect(yield* versionBytes(file.id, 2)).toBe("two")
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("concurrent uploads get distinct, consecutive numbers", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const { file } = yield* seedFile
      yield* Effect.all(
        [4, 5, 6, 7].map((i) =>
          attachments.addVersion(file.id, { filename: `v${i}.pdf`, data: text(`v${i}`) }),
        ),
        { concurrency: "unbounded" },
      )
      const ns = (yield* attachments.listVersions(file.id)).map((v) => v.n)
      expect(ns).toEqual([7, 6, 5, 4, 3, 2, 1])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("restore as latest copies the bytes into a new version", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const { file } = yield* seedFile
      const { attachment, version } = yield* attachments.restoreVersionAsLatest(file.id, 1)
      expect(attachment.version).toBe(4)
      expect(version.restoredFrom).toBe(1)
      expect(version.filename).toBe("Contract.pdf")
      expect(yield* versionBytes(file.id, 4)).toBe("one")

      const v1 = (yield* attachments.listVersions(file.id)).find((v) => v.n === 1)!
      expect(version.contentRef).not.toBe(v1.contentRef)

      const latest = yield* attachments.restoreVersionAsLatest(file.id, 4).pipe(Effect.flip)
      expect(latest._tag).toBe("AttachmentVersionRefused")
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("archive → restore, archive → delete; the latest is locked; numbers never reused", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const events = yield* EventStore
      const { file } = yield* seedFile

      const refuse = <R>(eff: Effect.Effect<unknown, { _tag: string }, R>) =>
        eff.pipe(
          Effect.flip,
          Effect.map((e) => e._tag),
        )
      expect(yield* refuse(attachments.archiveVersion(file.id, 3))).toBe("AttachmentVersionRefused")
      expect(yield* refuse(attachments.purgeVersion(file.id, 2))).toBe("AttachmentVersionRefused")
      expect(yield* refuse(attachments.restoreVersion(file.id, 2))).toBe("AttachmentVersionRefused")
      expect(yield* refuse(attachments.archiveVersion(file.id, 9))).toBe(
        "AttachmentVersionNotFound",
      )

      const archived = yield* attachments.archiveVersion(file.id, 2)
      expect(archived.version.archivedAt).not.toBeNull()
      expect(archived.version.archivedBy).toBe("tester")
      expect(archived.attachment.versionCount).toBe(2)
      // Archived versions stay downloadable.
      expect(yield* versionBytes(file.id, 2)).toBe("two")

      yield* attachments.restoreVersion(file.id, 2)
      yield* attachments.archiveVersion(file.id, 2)
      const v2 = (yield* attachments.listVersions(file.id)).find((v) => v.n === 2)!
      const purged = yield* attachments.purgeVersion(file.id, 2)
      expect(purged.version.purgedAt).not.toBeNull()
      expect(yield* stored(v2.contentRef)).toBe(false)
      expect(yield* refuse(attachments.downloadVersion(file.id, 2))).toBe(
        "AttachmentVersionNotFound",
      )
      // Tombstone kept; the next upload is 4, not 2.
      expect((yield* attachments.listVersions(file.id)).map((v) => v.n)).toEqual([3, 2, 1])
      const next = yield* attachments.addVersion(file.id, { filename: "x.pdf", data: text("x") })
      expect(next.version.n).toBe(4)

      const tags = (yield* events.readStream(file.id)).map((e) => e.eventType)
      expect(tags).toEqual([
        "AttachmentAdded",
        "AttachmentVersionAdded",
        "AttachmentVersionAdded",
        "AttachmentVersionArchived",
        "AttachmentVersionRestored",
        "AttachmentVersionArchived",
        "AttachmentVersionPurged",
        "AttachmentVersionAdded",
      ])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("widget files and archived files take no new versions", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const bucket = yield* attachments.upload({
        owner: { bucketId: crypto.randomUUID() },
        filename: "w.txt",
        data: text("w"),
      })
      const e1 = yield* attachments
        .addVersion(bucket.id, { filename: "w2.txt", data: text("w2") })
        .pipe(Effect.flip)
      expect(e1._tag).toBe("AttachmentVersionRefused")

      const { file } = yield* seedFile
      yield* attachments.archive(file.id)
      const e2 = yield* attachments
        .addVersion(file.id, { filename: "z.pdf", data: text("z") })
        .pipe(Effect.flip)
      expect(e2._tag).toBe("AttachmentVersionRefused")
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("purging the file deletes every version's bytes", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const { file } = yield* seedFile
      yield* attachments.archiveVersion(file.id, 1)
      const keys = (yield* attachments.listVersions(file.id)).map((v) => v.contentRef)
      yield* attachments.purge(file.id)
      for (const k of keys) expect(yield* stored(k)).toBe(false)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("purging the record deletes every version of every file, archived included", () =>
    Effect.gen(function* () {
      const attachments = yield* AttachmentService
      const records = yield* RecordService
      const sql = yield* PgClient.PgClient
      const { record, file } = yield* seedFile
      yield* attachments.archiveVersion(file.id, 1)
      const other = yield* attachments.upload({
        owner: { recordId: record.recordId },
        filename: "W-9.pdf",
        data: text("w9"),
      })
      yield* attachments.archive(other.id)
      const keys = [
        ...(yield* attachments.listVersions(file.id)),
        ...(yield* attachments.listVersions(other.id)),
      ].map((v) => v.contentRef)
      expect(keys.length).toBe(4)

      yield* records.purge({ recordVersionId: record.id })
      for (const k of keys) expect(yield* stored(k)).toBe(false)
      const queued = yield* sql`
        SELECT 1 FROM jobs
        WHERE ${sql.in("dedupe_key", keys.map(blobDeleteDedupeKey))} AND status <> 'done'`
      expect(queued.length).toBe(0)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("a failed blob delete stays queued until the drain succeeds", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const blob = yield* BlobStore
      const key = `test/${crypto.randomUUID()}`
      yield* blob.put(
        key,
        new ReadableStream({
          start: (c) => {
            c.enqueue(text("bytes"))
            c.close()
          },
        }),
      )
      yield* enqueueBlobDeletions(sql, null, [key])

      const down = { ...blob, del: () => Effect.fail(new BlobError({ message: "store down" })) }
      expect(yield* flushBlobDeletions(sql, down, [key])).toBe(0)
      const [row] = yield* sql<{ status: string; last_error: string }>`
        SELECT status, last_error FROM jobs WHERE dedupe_key = ${blobDeleteDedupeKey(key)}`
      expect(row).toMatchObject({ status: "pending", last_error: "store down" })
      expect(yield* stored(key)).toBe(true)

      // The worker's retry runs the handler on the queued payload.
      const [job] = yield* listJobs(sql, {
        kind: "blob.delete",
        status: "pending",
        limit: 1000,
      }).pipe(Effect.map((all) => all.filter((j) => j.dedupeKey === blobDeleteDedupeKey(key))))
      if (!job) throw new Error("blob.delete job missing")
      yield* blobDeleteHandler(job)
      expect(yield* stored(key)).toBe(false)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )
})
