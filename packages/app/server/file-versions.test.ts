import { randomUUID } from "node:crypto"
import {
  type Attachment,
  type AttachmentVersionChange,
  MAX_UPLOAD_BYTES,
  UPLOAD_FILENAME_HEADER,
  UPLOAD_NOTE_HEADER,
} from "@kahunalabs/contract"
import { describe, expect, it } from "vitest"
import { auth } from "./auth"
import { handleApi } from "./router"
import { cookieFor, HOST, rpcAs, signUp } from "./rpc-test-client"

/**
 * File versions end to end, through the real entry points: the raw-body version
 * upload route, the version download route and the typed RPCs — with an owner, a
 * second member (a record writer who uploaded nothing) and a non-member.
 */

const post = async (cookie: string, url: string, body: string, headers = {}) => {
  const res = await handleApi(
    new Request(`${HOST}${url}`, {
      method: "POST",
      body: new TextEncoder().encode(body),
      headers: { cookie, origin: HOST, ...headers },
    }),
  )
  if (!res) throw new Error("route not matched")
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const nameHeader = (name: string) => ({ [UPLOAD_FILENAME_HEADER]: encodeURIComponent(name) })

const get = async (cookie: string, url: string) => {
  const res = await handleApi(new Request(`${HOST}${url}`, { headers: { cookie, origin: HOST } }))
  if (!res) throw new Error("route not matched")
  return res
}

const codeOf = async (p: Promise<unknown>) =>
  p.then(
    () => "OK",
    (e: { code?: string }) => e.code ?? String(e),
  )

const setup = async () => {
  const owner = await signUp()
  const member = await signUp()
  const outsider = await signUp()
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId: owner.userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  await auth.api.addMember({
    body: { userId: member.userId, role: "member", organizationId: org.id },
  })
  const ownerCookie = await cookieFor(owner.email)
  const memberCookie = await cookieFor(member.email)
  const outsiderCookie = await cookieFor(outsider.email)
  const asOwner = rpcAs(ownerCookie)
  const asMember = rpcAs(memberCookie)
  const concept = await asOwner.call((c) =>
    c.createConcept({ name: `Vendor ${randomUUID().slice(0, 6)}` }),
  )
  const rv = await asOwner.call((c) => c.createRecord({ conceptId: concept.id, fields: {} }))
  const up = await post(
    ownerCookie,
    `/api/records/${rv.recordId}/attachments`,
    "one",
    nameHeader("Contract.pdf"),
  )
  const file = up.body as unknown as Attachment
  return { ownerCookie, memberCookie, outsiderCookie, asOwner, asMember, rv, file }
}

describe("file versions (HTTP + RPC)", () => {
  it("upload a version with a note, list, download any version, restore as latest", async () => {
    const s = await setup()
    try {
      expect(s.file.version).toBe(1)
      // Unicode name + note, uploaded by a writer who isn't the file's uploader.
      const v2 = await post(s.memberCookie, `/api/attachments/${s.file.id}/versions`, "two", {
        ...nameHeader("Kontrakt – signerad.pdf"),
        "content-type": "application/pdf",
        [UPLOAD_NOTE_HEADER]: encodeURIComponent("Signed by vendor ✓"),
      })
      expect(v2.status).toBe(200)
      const change = v2.body as unknown as AttachmentVersionChange
      expect(change.version.n).toBe(2)
      expect(change.version.note).toBe("Signed by vendor ✓")
      expect(change.attachment.filename).toBe("Contract.pdf")
      expect(change.attachment.version).toBe(2)

      const versions = await s.asMember.call((c) => c.listFileVersions({ id: s.file.id }))
      expect(versions.map((v) => [v.n, v.filename])).toEqual([
        [2, "Kontrakt – signerad.pdf"],
        [1, "Contract.pdf"],
      ])

      // Each version downloads under its own name; the file's own URL = latest.
      const d1 = await get(s.memberCookie, `/api/attachments/${s.file.id}/versions/1/download`)
      expect(d1.status).toBe(200)
      expect(await d1.text()).toBe("one")
      expect(d1.headers.get("content-disposition")).toContain("Contract.pdf")
      const d2 = await get(s.memberCookie, `/api/attachments/${s.file.id}/versions/2/download`)
      expect(d2.headers.get("content-disposition")).toContain(
        encodeURIComponent("Kontrakt – signerad.pdf"),
      )
      expect(d2.headers.get("content-security-policy")).toBeTruthy()
      const latest = await get(s.memberCookie, `/api/attachments/${s.file.id}/download`)
      expect(await latest.text()).toBe("two")
      expect(
        (await get(s.memberCookie, `/api/attachments/${s.file.id}/versions/9/download`)).status,
      ).toBe(404)
      expect(
        (await get(s.memberCookie, `/api/attachments/${s.file.id}/versions/x/download`)).status,
      ).toBe(404)

      const restored = await s.asMember.call((c) =>
        c.restoreFileVersionAsLatest({ id: s.file.id, n: 1 }),
      )
      expect(restored.version).toMatchObject({ n: 3, restoredFrom: 1 })
      const d3 = await get(s.memberCookie, `/api/attachments/${s.file.id}/download`)
      expect(await d3.text()).toBe("one")
    } finally {
      await s.asOwner.dispose()
      await s.asMember.dispose()
    }
  })

  it("any record writer archives, restores and deletes versions; the latest is locked", async () => {
    const s = await setup()
    try {
      await post(
        s.ownerCookie,
        `/api/attachments/${s.file.id}/versions`,
        "two",
        nameHeader("b.pdf"),
      )
      expect(
        await codeOf(s.asMember.call((c) => c.archiveFileVersion({ id: s.file.id, n: 2 }))),
      ).toBe("FILE_VERSION_REFUSED")
      expect(
        await codeOf(s.asMember.call((c) => c.deleteFileVersion({ id: s.file.id, n: 1 }))),
      ).toBe("FILE_VERSION_REFUSED")
      await s.asMember.call((c) => c.archiveFileVersion({ id: s.file.id, n: 1 }))
      await s.asMember.call((c) => c.restoreFileVersion({ id: s.file.id, n: 1 }))
      await s.asMember.call((c) => c.archiveFileVersion({ id: s.file.id, n: 1 }))
      const gone = await s.asMember.call((c) => c.deleteFileVersion({ id: s.file.id, n: 1 }))
      expect(gone.version.purgedAt).not.toBeNull()
      expect(
        (await get(s.memberCookie, `/api/attachments/${s.file.id}/versions/1/download`)).status,
      ).toBe(404)

      // Whole-file archive/delete: any record writer too.
      await s.asMember.call((c) => c.archiveFile({ id: s.file.id }))
      expect(
        await codeOf(s.asMember.call((c) => c.restoreFileVersionAsLatest({ id: s.file.id, n: 1 }))),
      ).toBe("FILE_VERSION_REFUSED")
      await s.asMember.call((c) => c.deleteFile({ id: s.file.id }))
    } finally {
      await s.asOwner.dispose()
      await s.asMember.dispose()
    }
  })

  it("refuses non-members, widget files and malformed uploads", async () => {
    const s = await setup()
    try {
      const url = `/api/attachments/${s.file.id}/versions`
      const outsider = await post(s.outsiderCookie, url, "x", nameHeader("x.pdf"))
      expect(outsider.status).toBeGreaterThanOrEqual(400)
      expect(
        (await get(s.outsiderCookie, `/api/attachments/${s.file.id}/versions/1/download`)).status,
      ).toBeGreaterThanOrEqual(400)

      expect((await post(s.ownerCookie, url, "x")).status).toBe(400)
      expect(
        (
          await post(s.ownerCookie, url, "x", {
            ...nameHeader("x.pdf"),
            [UPLOAD_NOTE_HEADER]: "%E0%A4%A",
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await post(s.ownerCookie, url, "x", {
            ...nameHeader("x.pdf"),
            "content-type": "multipart/form-data; boundary=x",
          })
        ).status,
      ).toBe(415)
      expect(
        (
          await post(s.ownerCookie, url, "x", {
            ...nameHeader("x.pdf"),
            "content-length": String(MAX_UPLOAD_BYTES + 1),
          })
        ).status,
      ).toBe(413)

      // A widget's own file: no versions, and still uploader-or-admin to archive.
      const bucket = await post(
        s.ownerCookie,
        `/api/buckets/${randomUUID()}/attachments`,
        "w",
        nameHeader("w.txt"),
      )
      const bucketId = bucket.body.id as string
      const v = await post(
        s.ownerCookie,
        `/api/attachments/${bucketId}/versions`,
        "w2",
        nameHeader("w2.txt"),
      )
      expect(v.status).toBe(409)
      expect(await codeOf(s.asMember.call((c) => c.archiveFile({ id: bucketId })))).toBe(
        "FORBIDDEN",
      )
    } finally {
      await s.asOwner.dispose()
      await s.asMember.dispose()
    }
  })
})
