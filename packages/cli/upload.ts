import { createReadStream, statSync } from "node:fs"
import { basename, extname } from "node:path"
import { Readable } from "node:stream"
import { MAX_UPLOAD_BYTES, uploadHeaders } from "@kahunalabs/contract"
import { CliError, EXIT, type ExitCode, exitCodeForStatus } from "./errors.ts"

/**
 * One file up to an upload route — the server's wire format (see `uploadRoute`
 * in packages/app/server/router.ts): the request body IS the file, its name in
 * `UPLOAD_FILENAME_HEADER`, its type as `content-type`. Headers come from the
 * contract's `uploadHeaders`, the same helper the SPA uses, so the two clients
 * cannot drift apart. `server/cli-upload.test.ts` drives THIS function against
 * the real route; change one side and that test fails.
 *
 * The bytes are STREAMED from disk, never read whole: a 100 MB file costs a
 * chunk of memory, not 100 MB. Kept free of the RPC runtime so the server's
 * contract test can import it without dragging in a session.
 */

/** A local file, checked before anything is sent. */
export interface LocalUpload {
  readonly path: string
  readonly name: string
  readonly size: number
}

/** Stat a local file for upload, or fail with a usable message. Refuses a file
 *  over the server's cap HERE, before it crosses the network to earn a 413. */
export const statUpload = (path: string): LocalUpload => {
  let size: number
  try {
    const st = statSync(path)
    if (!st.isFile()) throw new Error("not a file")
    size = st.size
  } catch {
    throw new CliError(`Cannot read ${path}.`, EXIT.notFound)
  }
  const name = basename(path)
  if (size > MAX_UPLOAD_BYTES) throw tooLarge(name, EXIT.usage)
  return { path, name, size }
}

const tooLarge = (name: string, exitCode: ExitCode) =>
  new CliError(
    `${name} is too large — the limit is ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.`,
    exitCode,
  )

/**
 * The type a browser would send for this extension — so a file uploaded from the
 * CLI is stored, and later served, exactly as the SPA would have stored it. An
 * unknown extension sends none (the row's mimeType stays null), as the SPA does.
 */
const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
}

export const mimeTypeOf = (name: string): string | undefined => MIME[extname(name).toLowerCase()]

/** POST one file to `path` (an upload route) and return the stored row's id. */
export const postFile = async (
  session: { host: string; cookie?: string | null },
  path: string,
  file: LocalUpload,
): Promise<{ id: string }> => {
  const res = await fetch(`${session.host}${path}`, {
    method: "POST",
    // A web stream over the file — `duplex: "half"` is required for a stream body.
    body: Readable.toWeb(createReadStream(file.path)) as unknown as ReadableStream<Uint8Array>,
    duplex: "half",
    // The session cookie is attached by hand: never follow a redirect with it.
    redirect: "manual",
    headers: {
      ...uploadHeaders({ name: file.name, type: mimeTypeOf(file.name) }),
      // Declared, so the server (and any proxy) can refuse an over-cap body before
      // reading it, and so the body isn't sent chunked — some proxies refuse that.
      "content-length": String(file.size),
      cookie: session.cookie ?? "",
      origin: session.host,
    },
  } as RequestInit).catch((e: unknown) => {
    throw new CliError(
      `Cannot reach ${session.host} (${e instanceof Error ? e.message : String(e)}).`,
      EXIT.failed,
    )
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (res.status === 413 || body?.error === "ATTACHMENT_TOO_LARGE")
      throw tooLarge(file.name, exitCodeForStatus(413))
    throw new CliError(
      body?.error ?? `Upload failed (HTTP ${res.status}).`,
      exitCodeForStatus(res.status),
    )
  }
  return (await res.json()) as { id: string }
}
