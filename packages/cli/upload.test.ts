import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_UPLOAD_BYTES, UPLOAD_FILENAME_HEADER } from "@kahunalabs/contract"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { CliError, EXIT } from "./errors.ts"
import { mimeTypeOf, postFile, statUpload } from "./upload.ts"

/**
 * The CLI's half of the upload wire format, against a stand-in server. The other
 * half — this same code against the real route — is
 * packages/app/server/cli-upload.test.ts.
 */

let server: Server
let host: string
let dir: string
let seen: { headers: IncomingHttpHeaders; body: Buffer } | undefined
let reply: { status: number; body: unknown } = { status: 200, body: { id: "att-1" } }

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "kahuna-upload-"))
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      seen = { headers: req.headers, body: Buffer.concat(chunks) }
      res.writeHead(reply.status, { "content-type": "application/json" })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true })
})

afterEach(() => {
  seen = undefined
  reply = { status: 200, body: { id: "att-1" } }
  vi.restoreAllMocks()
})

const file = (name: string, content: string | Uint8Array) => {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

describe("postFile", () => {
  it("sends the raw file with its name, type and length — not multipart", async () => {
    const name = "SOC 2 — rapport (final).pdf"
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256)
    const { id } = await postFile(
      { host, cookie: "s=1" },
      "/api/buckets/b/attachments",
      statUpload(file(name, bytes)),
    )
    expect(id).toBe("att-1")
    expect(seen?.headers["content-type"]).toBe("application/pdf")
    expect(seen?.headers[UPLOAD_FILENAME_HEADER]).toBe(encodeURIComponent(name))
    expect(seen?.headers["content-length"]).toBe(String(bytes.length))
    expect(seen?.headers.cookie).toBe("s=1")
    expect(seen?.headers.origin).toBe(host)
    expect(new Uint8Array(seen!.body)).toEqual(bytes)
  })

  it("streams the body from disk instead of reading the file into memory", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
    await postFile({ host }, "/api/attachments/staged", statUpload(file("a.txt", "abc")))
    const init = spy.mock.calls[0]?.[1]
    expect(init?.body).toBeInstanceOf(ReadableStream)
  })

  it("sends no content-type for an unknown extension (the row's type stays null)", async () => {
    await postFile({ host }, "/api/attachments/staged", statUpload(file("blob.weird", "x")))
    expect(seen?.headers["content-type"]).toBeUndefined()
  })

  it("prints the server's own message on a refusal", async () => {
    reply = { status: 415, body: { error: "something the server wants said" } }
    const err = await postFile({ host }, "/x", statUpload(file("a.txt", "a"))).catch((e) => e)
    expect(err).toBeInstanceOf(CliError)
    expect((err as CliError).message).toBe("something the server wants said")
  })

  it("names the limit on a 413", async () => {
    reply = { status: 413, body: { error: "ATTACHMENT_TOO_LARGE" } }
    const err = await postFile({ host }, "/x", statUpload(file("a.txt", "a"))).catch((e) => e)
    expect((err as CliError).message).toMatch(/too large — the limit is 100 MB/)
  })
})

describe("statUpload", () => {
  it("refuses a file over the cap before any request is made", () => {
    const path = file("huge.bin", "")
    truncateSync(path, MAX_UPLOAD_BYTES + 1) // sparse
    const spy = vi.spyOn(globalThis, "fetch")
    expect(() => statUpload(path)).toThrow(/too large/)
    expect(spy).not.toHaveBeenCalled()
  })

  it("accepts exactly the cap", () => {
    const path = file("max.bin", "")
    truncateSync(path, MAX_UPLOAD_BYTES)
    expect(statUpload(path).size).toBe(MAX_UPLOAD_BYTES)
  })

  it("fails with notFound for a missing path or a directory", () => {
    for (const p of [join(dir, "nope.pdf"), dir]) {
      const err = (() => {
        try {
          statUpload(p)
        } catch (e) {
          return e
        }
      })()
      expect((err as CliError).exitCode).toBe(EXIT.notFound)
    }
  })
})

describe("mimeTypeOf", () => {
  it("maps by extension, case-insensitively", () => {
    expect(mimeTypeOf("Report.PDF")).toBe("application/pdf")
    expect(mimeTypeOf("sheet.xlsx")).toContain("spreadsheetml")
    expect(mimeTypeOf("noext")).toBeUndefined()
  })
})
