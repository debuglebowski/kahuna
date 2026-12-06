import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { auth } from "./auth"
import { pool } from "./db"
import { setBindingEnabled } from "./integrations/mapping"
import { browseRemote } from "./integrations/scope"
import { type Binding, bindingsForConnection, reconcileOnce, runPull } from "./integrations/sync"
import { runPush, setBindingMode } from "./integrations/twoWay"
import { createUserDirect } from "./provision"
import { runEngine, systemScope } from "./runtime"
import { updateRecord } from "./use-cases"
import { connectZero, setZeroFetchForTest, zeroConnector } from "./zero"

/**
 * Zero against an in-memory API that speaks Zero's wire shapes: offset paging,
 * a JSON `where`, `{}` for a missing record, PATCH answering changed fields only.
 */

type Row = Record<string, unknown> & { id: string; updatedAt: string; createdAt: string }

const WS = "ws-1"

const makeZero = () => {
  let clock = Date.parse("2026-01-01T00:00:00Z")
  const tick = () => {
    clock += 1000
    return new Date(clock).toISOString()
  }
  const tables: Record<string, Map<string, Row>> = {
    companies: new Map(),
    contacts: new Map(),
    deals: new Map(),
    pipelineStages: new Map(),
  }
  const calls: string[] = []
  const patches: Array<{ path: string; body: unknown }> = []
  const put = (table: string, row: Record<string, unknown> & { id: string }) => {
    const prev = tables[table]!.get(row.id)
    const now = tick()
    tables[table]!.set(row.id, {
      workspaceId: WS,
      archived: false,
      ...prev,
      ...row,
      createdAt: (prev?.createdAt as string) ?? now,
      updatedAt: now,
    })
  }
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, cond]) => {
      const v = row[k]
      if (cond && typeof cond === "object") {
        const c = cond as Record<string, unknown>
        if ("$gte" in c) return String(v) >= String(c.$gte)
        if ("$in" in c) return (c.$in as unknown[]).includes(v)
        if ("$contains" in c) return String(v ?? "").includes(String(c.$contains))
        return false
      }
      return (v ?? false) === cond
    })
  const fetchImpl = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? "GET"
    calls.push(`${method} ${url.pathname}${url.search}`)
    if (init?.headers && (init.headers as Record<string, string>).authorization !== "Bearer zk")
      return new Response(JSON.stringify({ error: "bad token" }), { status: 401 })
    const [, , table, id] = url.pathname.split("/")
    if (table === "workspaces")
      return Response.json({ data: [{ id: WS, name: "Acme WS", archived: false }], total: 1 })
    const t = tables[table!]
    if (!t) return new Response("{}", { status: 404 })
    if (method === "GET" && id) {
      const row = t.get(id)
      return Response.json(row ? { data: row } : {})
    }
    if (method === "GET") {
      const where = JSON.parse(url.searchParams.get("where") ?? "{}")
      const order = JSON.parse(url.searchParams.get("orderBy") ?? '{"createdAt":"asc"}')
      const [key] = Object.keys(order)
      const dir = order[key!] === "desc" ? -1 : 1
      const rows = [...t.values()]
        .filter((r) => matches(r, where))
        .sort((a, b) => dir * String(a[key!]).localeCompare(String(b[key!])))
      const offset = Number(url.searchParams.get("offset") ?? 0)
      const limit = Number(url.searchParams.get("limit") ?? 100)
      return Response.json({ data: rows.slice(offset, offset + limit), total: rows.length })
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    if (method === "POST") {
      const newId = `${table}-${randomUUID().slice(0, 6)}`
      put(table!, { ...body, id: newId })
      return Response.json({ data: t.get(newId), sideEffects: [] })
    }
    if (method === "PATCH" && id) {
      patches.push({ path: url.pathname, body })
      put(table!, { id, ...body })
      return Response.json({ data: body, sideEffects: [] })
    }
    return new Response("{}", { status: 405 })
  }
  return { tables, put, calls, patches, fetchImpl }
}

const cookieHeader = (res: Response): string =>
  (res.headers.get("set-cookie") ?? "")
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")

const newOrg = async () => {
  const email = `u-${randomUUID()}@test.dev`
  const password = "password12345"
  const { userId } = await createUserDirect({ email, password, name: "Tester" })
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
  const headers = new Headers({ cookie: cookieHeader(signIn) })
  await auth.api.setActiveOrganization({ body: { organizationId: org.id }, headers })
  return { orgId: org.id, userId, headers }
}

const connect = (headers: Headers, body: unknown) => {
  const h = new Headers(headers)
  h.set("content-type", "application/json")
  return connectZero(
    new Request("http://localhost/api/integrations/zero/connect", {
      method: "POST",
      headers: h,
      body: JSON.stringify(body),
    }),
  )
}

/** Live records of a binding, by field key. */
const states = async (binding: Binding) => {
  const r = await pool.query<{ record_id: string; state: Record<string, unknown> }>(
    `SELECT DISTINCT ON (v.record_id) v.record_id, v.state
       FROM record_versions v JOIN records rec ON rec.id = v.record_id
      WHERE v.concept_id = $1 AND v.archived_at IS NULL AND rec.archived_at IS NULL
      ORDER BY v.record_id, v.version_seq DESC`,
    [binding.conceptId],
  )
  const byKey = (s: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(binding.fieldMap).map(([k, id]) => [k, s[id] ?? null]))
  return r.rows.map(
    (row) => ({ recordId: row.record_id, ...byKey(row.state) }) as Record<string, unknown>,
  )
}

describe("Zero connector", () => {
  const oldEnv = { ...process.env }
  let zero: ReturnType<typeof makeZero>

  beforeEach(() => {
    process.env.INTEGRATION_ENCRYPTION_KEY =
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    zero = makeZero()
    setZeroFetchForTest(zero.fetchImpl as typeof fetch)
  })
  afterEach(() => {
    setZeroFetchForTest(fetch)
    process.env = { ...oldEnv }
  })

  const setup = async () => {
    const org = await newOrg()
    const res = await connect(org.headers, { apiKey: "zk" })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ connected: true, workspaceName: "Acme WS" })
    const conn = (await zeroConnector.activeConnections()).find((c) => c.orgId === org.orgId)!
    // Nothing is provisioned or pulled until someone picks a target.
    const unset = await bindingsForConnection("zero", conn.id)
    expect(unset).toHaveLength(3)
    expect(unset.every((b) => b.conceptId === null)).toBe(true)
    await reconcileOnce()
    const queued = await pool.query(
      `SELECT 1 FROM jobs WHERE payload->>'bindingId' = ANY($1::text[])`,
      [unset.map((b) => b.id)],
    )
    expect(queued.rowCount).toBe(0)
    // Enabling without a mapping lands each object in Zero's own concept.
    for (const b of unset) await setBindingEnabled(org.orgId, b.id, true)
    const bindings = await bindingsForConnection("zero", conn.id)
    const of = (type: string) => bindings.find((b) => b.objectType === type)!
    return { ...org, conn, company: of("company"), contact: of("contact"), deal: of("deal") }
  }

  it("rejects a bad key; connects, binds all three objects", async () => {
    const org = await newOrg()
    const bad = await connect(org.headers, { apiKey: "nope" })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: "INVALID_API_KEY" })
    const t = await setup()
    expect([t.company, t.contact, t.deal].every((b) => b?.conceptId)).toBe(true)
  })

  it("mirrors companies, contacts and deals with company + stage names resolved", async () => {
    const t = await setup()
    zero.put("pipelineStages", { id: "st-1", name: "Discovery", type: "lead", pipelineId: "p1" })
    zero.put("pipelineStages", { id: "st-2", name: "Won", type: "won", pipelineId: "p1" })
    zero.put("companies", { id: "c1", name: "Acme", domain: "acme.com" })
    zero.put("contacts", { id: "p1", name: "Ann", email: "ann@acme.com", companyId: "c1" })
    zero.put("deals", {
      id: "d1",
      name: "Acme renewal",
      stage: "st-1",
      pipelineId: "p1",
      value: 1200,
      closeDate: "2026-03-01",
      companyId: "c1",
    })
    for (const b of [t.company, t.contact, t.deal]) await runPull(b.id)

    expect(await states(t.company)).toEqual([
      expect.objectContaining({ zeroId: "c1", name: "Acme", domain: "acme.com" }),
    ])
    expect(await states(t.contact)).toEqual([
      expect.objectContaining({ zeroId: "p1", name: "Ann", company: "Acme" }),
    ])
    expect(await states(t.deal)).toEqual([
      expect.objectContaining({
        zeroId: "d1",
        stage: "Discovery",
        stageType: "lead",
        value: 1200,
        company: "Acme",
      }),
    ])
    // Every list call is scoped to the connected workspace.
    expect(
      zero.calls
        .filter((c) => /GET \/api\/(companies|contacts|deals)\?/.test(c) && !c.includes("%24in"))
        .every((c) => decodeURIComponent(c).includes(`"workspaceId":"${WS}"`)),
    ).toBe(true)
  })

  it("incremental: edits arrive, an archive upstream archives the record; full snapshot sweeps", async () => {
    const t = await setup()
    zero.put("companies", { id: "c1", name: "Acme" })
    zero.put("companies", { id: "c2", name: "Globex" })
    zero.put("companies", { id: "c3", name: "Initech" })
    await runPull(t.company.id)
    expect(await states(t.company)).toHaveLength(3)

    zero.put("companies", { id: "c1", name: "Acme Inc" })
    zero.put("companies", { id: "c2", archived: true })
    await runPull(t.company.id)
    const mid = await states(t.company)
    expect(mid.map((s) => s.name).sort()).toEqual(["Acme Inc", "Initech"])

    // Hard-deleted upstream: only a full snapshot can tell.
    zero.tables.companies!.delete("c3")
    await pool.query(`UPDATE integration_binding SET cursor = '{}'::jsonb WHERE id = $1`, [
      t.company.id,
    ])
    await runPull(t.company.id)
    expect((await states(t.company)).map((s) => s.name)).toEqual(["Acme Inc"])
  })

  it("pages past 100 rows without losing any", async () => {
    const t = await setup()
    for (let i = 0; i < 230; i++) zero.put("companies", { id: `c${i}`, name: `Co ${i}` })
    await runPull(t.company.id)
    expect(await states(t.company)).toHaveLength(230)
  })

  it("two-way: a stage edit is pushed as the stage uuid of the deal's pipeline", async () => {
    const t = await setup()
    zero.put("pipelineStages", { id: "a-won", name: "Won", type: "won", pipelineId: "pA" })
    zero.put("pipelineStages", { id: "b-won", name: "Won", type: "won", pipelineId: "pB" })
    zero.put("pipelineStages", { id: "b-lead", name: "Lead", type: "lead", pipelineId: "pB" })
    zero.put("deals", { id: "d1", name: "Big deal", stage: "b-lead", pipelineId: "pB" })
    await runPull(t.deal.id)
    await setBindingMode(t.orgId, t.deal.id, "two_way")

    const [deal] = await states(t.deal)
    const head = await pool.query<{ id: string; version: number }>(
      `SELECT id, version FROM record_versions WHERE record_id = $1 ORDER BY version_seq DESC LIMIT 1`,
      [deal!.recordId],
    )
    const res = await runEngine(
      systemScope(t.orgId, t.userId),
      updateRecord(head.rows[0]!.id, Number(head.rows[0]!.version), {
        [t.deal.fieldMap.stage!]: "Won",
        [t.deal.fieldMap.value!]: 5000,
      }),
    )
    expect(res.ok).toBe(true)

    const link = await pool.query<{ id: string }>(
      `SELECT id FROM integration_link WHERE binding_id = $1 AND record_id = $2`,
      [t.deal.id, deal!.recordId],
    )
    const out = await runPush(t.deal.id, link.rows[0]!.id)
    expect([...out.pushed].sort()).toEqual(["stage", "value"])
    expect(zero.patches).toEqual([{ path: "/api/deals/d1", body: { value: 5000, stage: "b-won" } }])
    expect(await states(t.deal)).toEqual([
      expect.objectContaining({ stage: "Won", stageType: "won", value: 5000 }),
    ])
  })

  it("a record missing upstream (200 + {}) reads as deleted", async () => {
    const t = await setup()
    const object = zeroConnector.sync!.objects.find((o) => o.type === "company")!
    expect(await object.fetchOne(t.conn, "nope")).toBeNull()
  })

  it("browses newest first, searches by name, skips archived", async () => {
    const t = await setup()
    zero.put("companies", { id: "c1", name: "Acme", domain: "acme.com" })
    zero.put("companies", { id: "c2", name: "Beta" })
    zero.put("companies", { id: "c3", name: "Acme Two", archived: true })
    const page = await browseRemote(t.orgId, t.company.id, { search: null, page: null })
    expect(page.items.map((i) => [i.externalId, i.label, i.detail])).toEqual([
      ["c2", "Beta", null],
      ["c1", "Acme", "acme.com"],
    ])
    expect(page.nextPage).toBeNull()
    const found = await browseRemote(t.orgId, t.company.id, { search: "Acme", page: null })
    expect(found.items.map((i) => i.externalId)).toEqual(["c1"])
  })
})
