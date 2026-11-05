import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { MAX_UPLOAD_BYTES } from "@kahunalabs/contract"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
// The CLI's REAL upload code, not a re-implementation: this file is the contract
// test between the two sides of the upload wire format. Change the format on one
// side only and it fails here instead of on a customer's deployment (e3d6cea
// moved the server to raw bodies and left the CLI posting multipart).
import { postFile, statUpload } from "../../cli/upload.ts"
import { auth } from "./auth"
import { createUserDirect } from "./provision"
import { handleApi } from "./router"

/**
 * The published CLI runs on Node, so it is driven over a REAL HTTP hop (Node's
 * fetch → node:http → `handleApi`) — an in-process `fetch` stub would skip the
 * parts that broke: the body framing, Content-Length, and the headers undici
 * actually sends.
 */

let server: Server
let host: string
let dir: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "kahuna-cli-upload-"))
  server = createServer(async (req, res) => {
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers))
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v)
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    const response =
      (await handleApi(
        new Request(`${host}${req.url}`, {
          method: req.method,
          headers,
          body: hasBody
            ? (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>)
            : undefined,
          duplex: "half",
        } as RequestInit),
      )) ?? new Response("no route", { status: 404 })
    res.writeHead(response.status, Object.fromEntries(response.headers))
    if (response.body) for await (const chunk of response.body) res.write(chunk)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true })
})

const session = async () => {
  const email = `cli-up-${randomUUID()}@test.dev`
  const password = "password12345"
  const created = await createUserDirect({ email, password, name: "Tester" })
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
  const cookie = (signIn.headers.get("set-cookie") ?? "")
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId: created.userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: new Headers({ cookie }),
  })
  return { host, cookie }
}

const download = async (cookie: string, id: string) => {
  const res = await fetch(`${host}/api/attachments/${id}/download`, {
    headers: { cookie, origin: host },
  })
  expect(res.status).toBe(200)
  return new Uint8Array(await res.arrayBuffer())
}

describe("CLI upload ↔ server upload route (the wire contract)", () => {
  it("a bucket upload round-trips: bytes, name and type as the CLI sent them", async () => {
    const s = await session()
    const name = "SOC 2 Type II — 2025 (final).pdf"
    const path = join(dir, name)
    const bytes = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => i % 251)
    writeFileSync(path, bytes)

    // postFile hands back the server's row; the stored metadata is what the CLI sent.
    const row = (await postFile(
      s,
      `/api/buckets/${randomUUID()}/attachments`,
      statUpload(path),
    )) as { id: string; filename: string; mimeType: string | null; sizeBytes: number }
    expect(row).toMatchObject({
      filename: name,
      mimeType: "application/pdf",
      sizeBytes: bytes.length,
    })
    const res = await fetch(`${host}/api/attachments/${row.id}/download`, {
      headers: { cookie: s.cookie, origin: host },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-disposition")).toContain(
      `filename*=UTF-8''${encodeURIComponent(name)}`,
    )
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it("a staged upload (record create --file) is accepted", async () => {
    const s = await session()
    const path = join(dir, "notes.txt")
    writeFileSync(path, "hello")
    const { id } = await postFile(s, "/api/attachments/staged", statUpload(path))
    expect(await download(s.cookie, id)).toEqual(new TextEncoder().encode("hello"))
  })

  it("exactly MAX_UPLOAD_BYTES goes through from Node, streamed from disk", async () => {
    const s = await session()
    const path = join(dir, "max.bin")
    writeFileSync(path, "")
    truncateSync(path, MAX_UPLOAD_BYTES) // sparse: no 100 MB written to make it
    const { id } = await postFile(s, `/api/buckets/${randomUUID()}/attachments`, statUpload(path))
    const res = await fetch(`${host}/api/attachments/${id}/download`, {
      headers: { cookie: s.cookie, origin: host },
    })
    let read = 0
    for await (const chunk of res.body!) read += chunk.byteLength
    expect(read).toBe(MAX_UPLOAD_BYTES)
  }, 120_000)

  it("a pre-streaming (multipart) CLI is told to update the CLI, not to reload", async () => {
    // What `kahuna` ≤ 0.0.19 sends: a FormData body from Node's fetch.
    const s = await session()
    const form = new FormData()
    form.append("file", new Blob([new Uint8Array([1, 2, 3])]), "a.bin")
    const res = await fetch(`${host}/api/buckets/${randomUUID()}/attachments`, {
      method: "POST",
      body: form,
      headers: { cookie: s.cookie, origin: host },
    })
    expect(res.status).toBe(415)
    const { error } = (await res.json()) as { error: string }
    expect(error).toMatch(/kahuna cli update/)
    expect(error).not.toMatch(/reload/i)
  })
})
