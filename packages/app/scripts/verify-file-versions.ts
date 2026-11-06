/* File versions in the real UI: upload a new version with a note, the history
 * modal, restore as latest, archive → delete a version, preview one, activity.
 * Drives the real buttons in headless Chrome; prints the record + org ids so the
 * caller can check the blob store after the purge at the end.
 *
 * BASE/API default to the throwaway stack. SHOT=<path> saves screenshots. */
import { spawn } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { layerRpcProtocolHttp, makeKahunaClient } from "@kahunalabs/contract"
import { Context, Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcSerialization } from "effect/rpc"
import { newWidget } from "../src/lib/dashboards"
import { provisionVerifyIdentity } from "./verify-session"

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
const BASE = process.env.BASE ?? "http://localhost:5199"
const API = process.env.API ?? "http://localhost:3199"
const SHOT = process.env.SHOT
const PROFILE = `/tmp/file-versions-profile-${process.pid}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let failures = 0
const ok = (label: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? ` — ${extra}` : ""}`)
  if (!cond) failures++
}

try {
  const r = await fetch(`${BASE}/`)
  if (!r.ok) throw new Error(`status ${r.status}`)
} catch (e) {
  console.error(`FATAL: no dev server on ${BASE}:`, e)
  process.exit(1)
}

const proc = spawn(
  CHROME,
  [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${PROFILE}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1600,1000",
    "--hide-scrollbars",
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
)
const wsUrl: string = await new Promise((resolve, reject) => {
  let buf = ""
  const t = setTimeout(() => reject(new Error(`chrome ws url timeout; stderr: ${buf}`)), 15000)
  proc.stderr.on("data", (d: Buffer) => {
    buf += d.toString()
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
    if (m?.[1]) {
      clearTimeout(t)
      resolve(m[1])
    }
  })
})

let idSeq = 0
// biome-ignore lint/suspicious/noExplicitAny: raw CDP envelopes
const pending = new Map<number, { res: (v: any) => void; rej: (e: unknown) => void }>()
const ws = new WebSocket(wsUrl)
await new Promise<void>((res, rej) => {
  ws.onopen = () => res()
  ws.onerror = (e) => rej(e)
})
ws.onclose = () => {
  for (const p of pending.values()) p.rej(new Error("browser websocket closed"))
  pending.clear()
}
ws.onmessage = (ev) => {
  const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString())
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) p?.rej(new Error(`${msg.error.message} ${msg.error.data ?? ""}`))
    else p?.res(msg.result)
  }
}
// biome-ignore lint/suspicious/noExplicitAny: raw CDP envelopes
function send(method: string, params: any = {}, sid?: string): Promise<any> {
  const id = ++idSeq
  ws.send(JSON.stringify({ id, method, params, sessionId: sid }))
  return new Promise((res, rej) => pending.set(id, { res, rej }))
}
const { targetId } = await send("Target.createTarget", { url: "about:blank" })
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
await send("Page.enable", {}, sessionId)
await send("Runtime.enable", {}, sessionId)
await send("Network.enable", {}, sessionId)

// biome-ignore lint/suspicious/noExplicitAny: eval returns arbitrary JSON
async function evaljs(expression: string): Promise<any> {
  const r = await send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.text}`)
  return r.result.value
}
const text = () => evaljs("document.body.innerText") as Promise<string>
async function until(label: string, ms: number, fn: () => Promise<boolean>) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return
    await sleep(250)
  }
  throw new Error(`timeout: ${label}\n${(await text().catch(() => "")).slice(0, 800)}`)
}
const POINTER = `(el) => {
  const o = { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, button: 0, pointerType: "mouse" }
  el.dispatchEvent(new PointerEvent("pointerdown", o)); el.dispatchEvent(new MouseEvent("mousedown", o))
  el.dispatchEvent(new PointerEvent("pointerup", o)); el.dispatchEvent(new MouseEvent("mouseup", o))
  el.click()
}`
const clickText = (needle: string, sel = "button, [role=option], a, [role=menuitem]") =>
  evaljs(`(() => {
    const press = ${POINTER}
    const el = [...document.querySelectorAll(${JSON.stringify(sel)})]
      .find((e) => (e.textContent ?? "").trim().includes(${JSON.stringify(needle)}))
    if (!el) return false
    press(el); return true
  })()`) as Promise<boolean>
/** Click by aria-label — how the row actions identify themselves. */
const clickLabel = (label: string) =>
  evaljs(`(() => {
    const press = ${POINTER}
    const el = document.querySelector('[aria-label=${JSON.stringify(label)}]')
    if (!el) return false
    press(el); return true
  })()`) as Promise<boolean>
/** Click a row action on the row for a NAMED file. The labels ("Archive file")
 *  repeat per row, so a bare querySelector hits whichever row is first — with more
 *  than one file that silently acts on the wrong one. */
const clickRowAction = (filename: string, label: string) =>
  evaljs(`(() => {
    const press = ${POINTER}
    const row = [...document.querySelectorAll("div")].find(
      (d) => d.querySelector('[aria-label=${JSON.stringify(label)}]') &&
             (d.textContent ?? "").includes(${JSON.stringify(filename)}) &&
             // innermost such row: no descendant also qualifies
             ![...d.querySelectorAll("div")].some(
               (c) => c.querySelector('[aria-label=${JSON.stringify(label)}]') &&
                      (c.textContent ?? "").includes(${JSON.stringify(filename)}),
             ),
    )
    const el = row?.querySelector('[aria-label=${JSON.stringify(label)}]')
    if (!el) return false
    press(el); return true
  })()`) as Promise<boolean>
const hasLabel = (label: string) =>
  evaljs(`!!document.querySelector('[aria-label=${JSON.stringify(label)}]')`) as Promise<boolean>

// ── sign in (account + org provisioned out of band: sign-up is closed) ──
console.log("step: sign in")
const identity = await provisionVerifyIdentity("file-versions")
await send("Page.navigate", { url: `${BASE}/` }, sessionId)
await until("auth page", 60000, async () => (await text()).includes("Sign in to your org"))
await evaljs(`(() => {
  const set = (el, v) => {
    const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set
    s.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true }))
  }
  const ins = [...document.querySelectorAll("form input")]
  set(ins[0], ${JSON.stringify(identity.email)}); set(ins[1], ${JSON.stringify(identity.password)})
  document.querySelector('form button[type="submit"]').click()
  return true
})()`)
await until("app shell", 60000, async () => !(await text()).includes("Sign in to your org"))
await until("active org", 40000, async () =>
  Boolean(
    JSON.parse((await evaljs(`fetch("/api/auth/get-session").then((r) => r.text())`)) || "null")
      ?.session?.activeOrganizationId,
  ),
)

// ── a record dashboard with a Files widget, and a record to open ──
const { cookies } = await send("Network.getCookies", { urls: [BASE] }, sessionId)
const cookie = (cookies as { name: string; value: string }[])
  .map((c) => `${c.name}=${c.value}`)
  .join("; ")
const CookieFetch = Layer.succeed(FetchHttpClient.Fetch, ((
  input: RequestInfo | URL,
  init?: RequestInit,
) => fetch(input, { ...init, headers: { ...(init?.headers ?? {}), cookie } })) as typeof fetch)
const makeClient = makeKahunaClient
type Client = Effect.Success<typeof makeClient>
class ApiClient extends Context.Service<ApiClient, Client>()("verify-file-versions/ApiClient") {}
const runtime = ManagedRuntime.make(
  Layer.effect(ApiClient, makeClient).pipe(
    Layer.provide(
      layerRpcProtocolHttp({ url: `${API}/api/rpc` }).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(CookieFetch),
        Layer.provide(RpcSerialization.layerNdjson),
      ),
    ),
  ),
)
const call = <T>(f: (c: Client) => Effect.Effect<unknown, unknown, never>): Promise<T> =>
  runtime.runPromise(Effect.flatMap(ApiClient, f) as Effect.Effect<T, unknown, never>)

console.log("step: build a record view with a Files widget")
const concepts = await call<ReadonlyArray<{ id: string; name: string }>>((c) => c.listConcepts({}))
const concept = concepts[0]
if (!concept) {
  console.log("FATAL: org seeded no concepts")
  process.exit(1)
}
const record = await call<{ id: string; recordId: string }>((c) =>
  c.createRecord({ conceptId: concept.id, fields: {} }),
)
const dim = { unit: "fr" as const, value: 1, min: 6 }
await call<{ id: string }>((c) =>
  c.createDashboard({
    name: `File Versions ${concept.name}`,
    scope: "org",
    kind: "record",
    conceptId: concept.id,
    body: { direction: "col", children: [{ ...newWidget("files", true), w: dim, h: dim }] },
    // biome-ignore lint/suspicious/noExplicitAny: body is the wire union
  } as any),
)

// ── upload a file, then exercise the row actions ──
const PDF_B64 = Buffer.from(
  `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 44>>stream
BT /F1 18 Tf 20 40 Td (Hello PDF) Tj ET
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
`,
).toString("base64")

/** Put a file on a file input — the one inside the open dialog when `inDialog`. */
const pick = (name: string, body: string, inDialog = false) =>
  evaljs(`(() => {
    const scope = ${inDialog} ? document.querySelector('[role=dialog]') : document
    const input = scope?.querySelector('input[type=file]')
    if (!input) return "no input"
    const bytes = Uint8Array.from(atob(${JSON.stringify(body)}), (c) => c.charCodeAt(0))
    const file = new File([bytes], ${JSON.stringify(name)}, { type: "application/pdf" })
    const dt = new DataTransfer(); dt.items.add(file)
    Object.defineProperty(input, "files", { value: dt.files, configurable: true })
    input.dispatchEvent(new Event("change", { bubbles: true }))
    return "ok"
  })()`)
const dialogText = () =>
  evaljs(
    `[...document.querySelectorAll('[role=dialog], [role=alertdialog]')].map((d) => d.innerText).join("\\n")`,
  ) as Promise<string>
const shot = async (suffix: string) => {
  if (!SHOT) return
  const s = await send("Page.captureScreenshot", { format: "png" }, sessionId)
  const out = SHOT.replace(/\.png$/, `-${suffix}.png`)
  writeFileSync(out, Buffer.from(s.data, "base64"))
  console.log(`  screenshot → ${out}`)
}
const pressEscape = async () => {
  for (const type of ["keyDown", "keyUp"])
    await send(
      "Input.dispatchKeyEvent",
      { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
      sessionId,
    )
  await sleep(400)
}

console.log("step: upload Contract.pdf")
await send("Page.navigate", { url: `${BASE}/records/${record.id}` }, sessionId)
await until("drop zone", 30000, async () =>
  (await text()).includes("Drop files or click to upload"),
)
await pick("Contract.pdf", PDF_B64)
await until("file listed", 20000, async () => (await text()).includes("Contract.pdf"))
ok("file uploaded", (await text()).includes("Contract.pdf"))
ok("row offers Upload new version", await hasLabel("Upload new version"))
ok("row offers Version history", await hasLabel("Version history"))

console.log("step: upload a new version with a note")
await clickLabel("Upload new version")
await until("upload modal", 10000, async () => (await dialogText()).includes("Upload new version"))
await pick("Contract-signed.pdf", PDF_B64, true)
await evaljs(`(() => {
  const el = document.getElementById("version-note")
  const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set
  s.call(el, "Signed by vendor"); el.dispatchEvent(new Event("input", { bubbles: true }))
  return true
})()`)
await until("file picked", 5000, async () => (await dialogText()).includes("Contract-signed.pdf"))
await shot("upload")
ok("modal names the next version", (await dialogText()).includes("Upload as v2"))
await clickText("Upload as v2", "button")
await until("modal closed", 20000, async () => !(await dialogText()).includes("Upload new version"))
await until("v2 badge", 20000, async () => (await text()).includes("v2"))
ok(
  "row keeps its name and shows v2",
  (await text()).includes("Contract.pdf") && (await text()).includes("v2"),
)

console.log("step: version history")
await clickLabel("Version history")
await until("history", 10000, async () => (await dialogText()).includes("versions"))
await until("rows", 10000, async () => (await dialogText()).includes("Signed by vendor"))
let d = await dialogText()
ok(
  "history lists v2 (latest, with note) and v1",
  d.includes("v2") && d.includes("v1") && d.includes("Latest") && d.includes("Signed by vendor"),
)
ok("history shows the version's own filename", d.includes("Contract-signed.pdf"))

console.log("step: restore v1 as latest")
ok("v1 offers Restore as latest", await clickText("Restore as latest", "button"))
await until("v3", 20000, async () => (await dialogText()).includes("v3"))
d = await dialogText()
ok("restore made v3 from v1", d.includes("v3") && d.includes("from v1"))

console.log("step: archive v2 → show archived → delete v2")
ok("archive v2", await clickLabel("Archive v2"))
await until("v2 hidden", 10000, async () => (await dialogText()).includes("Show archived (1)"))
ok(
  "archived v2 drops out behind “Show archived”",
  (await dialogText()).includes("Show archived (1)"),
)
await clickText("Show archived (1)", "button")
await until("archived shown", 10000, async () => await hasLabel("Delete v2"))
await shot("history")
ok("archived v2 offers Delete", await clickLabel("Delete v2"))
await until("confirm", 10000, async () => (await dialogText()).includes("Delete version 2?"))
await clickText("Delete v2", "[role=alertdialog] button")
await until("tombstone", 20000, async () => (await dialogText()).includes("deleted"))
ok("deleted v2 stays as a tombstone", (await dialogText()).includes("deleted"))

console.log("step: preview v1")
ok("preview v1", await clickLabel("Preview v1"))
await until("preview", 10000, async () =>
  Boolean(await evaljs(`!!document.querySelector('[role=dialog] object[type="application/pdf"]')`)),
).catch(() => {})
const src = await evaljs(
  `document.querySelector('[role=dialog] object')?.getAttribute("data") ?? ""`,
)
ok(
  "preview loads that version's bytes",
  String(src).includes("/versions/1/download?inline=1"),
  String(src),
)
await shot("preview")
await pressEscape()
await pressEscape()

console.log("step: record activity")
const feed = await call<ReadonlyArray<{ eventType: string }>>((c) =>
  c.getActivity({ subjectId: record.recordId }),
)
const types = feed.map((e) => e.eventType)
ok(
  "activity has the version events",
  ["AttachmentVersionAdded", "AttachmentVersionArchived", "AttachmentVersionPurged"].every((t) =>
    types.includes(t),
  ),
  types.join(","),
)
await send("Page.navigate", { url: `${BASE}/records/${record.id}` }, sessionId)
await until("page", 20000, async () => (await text()).includes("Contract.pdf"))
await shot("record")

console.log(`RECORD ${record.recordId} ${record.id} ORG ${identity.orgId}`)
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`)
ws.close()
proc.kill()
await sleep(300)
rmSync(PROFILE, { recursive: true, force: true })
await runtime.dispose()
process.exit(failures === 0 ? 0 : 1)
