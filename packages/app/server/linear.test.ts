import { createHmac, randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { linearConnection } from "#db"
import { auth } from "./auth"
import { db, pool } from "./db"
import { decryptToken, encryptToken } from "./integrations/crypto"
import {
  type Binding,
  enqueuePull,
  ensureBinding,
  FETCH_JOB,
  runFetch,
  runPull,
} from "./integrations/sync"
import { enabledBinding } from "./integrations/testSupport"
import {
  closeLinearIssue,
  connectLinear,
  handleLinearWebhook,
  linearConnector,
  linearGraphQL,
  linearStatus,
  setLinearFetchForTest,
  updateLinearIssue,
} from "./linear"
import { createUserDirect } from "./provision"

const cookieHeader = (res: Response): string =>
  (res.headers.get("set-cookie") ?? "")
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")

const signUpAndOrg = async () => {
  const email = `u-${randomUUID()}@test.dev`
  const password = "password12345"
  const created = await createUserDirect({ email, password, name: "Tester" })
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
  const headers = new Headers({ cookie: cookieHeader(signIn) })
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId: created.userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  await auth.api.setActiveOrganization({ body: { organizationId: org.id }, headers })
  const session = await auth.api.getSession({ headers })
  if (!session?.user) throw new Error("missing session")
  return { headers, orgId: org.id, userId: session.user.id }
}

const okData = (data: unknown) =>
  new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } })

/** Parse the GraphQL document + variables out of a mocked fetch init. */
const queryOf = (init: Parameters<typeof fetch>[1]): { query: string; variables: unknown } => {
  try {
    return JSON.parse(String(init?.body ?? "{}"))
  } catch {
    return { query: "", variables: undefined }
  }
}

const postConnect = (actor: { headers: Headers }, body: unknown) => {
  const headers = new Headers(actor.headers)
  headers.set("content-type", "application/json")
  return connectLinear(
    new Request("http://localhost/api/integrations/linear/connect", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  )
}

const insertConnection = async (
  actor: { orgId: string; userId: string },
  extra: Partial<typeof linearConnection.$inferInsert> = {},
) => {
  const [row] = await db
    .insert(linearConnection)
    .values({
      orgId: actor.orgId,
      userId: actor.userId,
      token: encryptToken("lin_k"),
      webhookToken: randomUUID(),
      ...extra,
    })
    .returning()
  if (!row) throw new Error("missing connection")
  return row
}

const issueNode = (id: string, identifier: string, title: string) => ({
  id,
  identifier,
  title,
  updatedAt: "2026-06-10T00:00:00Z",
  state: { name: "In Progress", type: "started" },
  team: { id: "t1", key: "ENG" },
})

const issueBinding = (connection: typeof linearConnection.$inferSelect) =>
  enabledBinding(linearConnector, connection, linearConnector.sync!.objects[0]!)

/** Live tickets of a binding, keyed by field KEY (not field id). */
const ticketStates = async (binding: Binding) => {
  const r = await pool.query<{ state: Record<string, unknown> }>(
    `SELECT DISTINCT ON (v.record_id) v.state
       FROM record_versions v JOIN records rec ON rec.id = v.record_id
      WHERE v.concept_id = $1 AND v.archived_at IS NULL AND rec.archived_at IS NULL
      ORDER BY v.record_id, v.version_seq DESC`,
    [binding.conceptId],
  )
  return r.rows
    .map(({ state }) =>
      Object.fromEntries(
        Object.entries(binding.fieldMap).map(([key, id]) => [key, state[id] ?? null]),
      ),
    )
    .sort((a, b) => String(a.identifier).localeCompare(String(b.identifier)))
}

describe("Linear integration", () => {
  const oldEnv = { ...process.env }

  beforeEach(() => {
    process.env.INTEGRATION_ENCRYPTION_KEY =
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
  })

  afterEach(() => {
    setLinearFetchForTest(fetch)
    process.env = { ...oldEnv }
  })

  it("retries a 429 and returns the data payload", async () => {
    let calls = 0
    setLinearFetchForTest(async () => {
      calls += 1
      if (calls === 1)
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } })
      return okData({ ok: true })
    })
    const out = await linearGraphQL<{ ok: boolean }>("k", "query { ok }")
    expect(out.ok).toBe(true)
    expect(calls).toBe(2)
  })

  it("gives up after retrying 5xx and throws with the status", async () => {
    let calls = 0
    setLinearFetchForTest(async () => {
      calls += 1
      return new Response("boom", { status: 503, headers: { "retry-after": "0" } })
    })
    await expect(linearGraphQL("k", "query { ok }")).rejects.toThrow(/Linear API 503/)
    expect(calls).toBe(4) // initial + 3 retries
  })

  it("surfaces a GraphQL errors array as a thrown error", async () => {
    setLinearFetchForTest(
      async () =>
        new Response(JSON.stringify({ errors: [{ message: "nope" }] }), {
          headers: { "content-type": "application/json" },
        }),
    )
    await expect(linearGraphQL("k", "query { ok }")).rejects.toThrow(/Linear GraphQL error: nope/)
  })

  it("connect validates the key via viewer and stores it encrypted", async () => {
    const actor = await signUpAndOrg()
    setLinearFetchForTest(async (_input, init) => {
      const { query } = queryOf(init)
      expect(new Headers(init?.headers).get("authorization")).toBe("lin_live_key")
      if (query.includes("viewer")) return okData({ viewer: { id: "usr_1", name: "Ada" } })
      return new Response("unexpected", { status: 500 })
    })

    const res = await postConnect(actor, { apiKey: "lin_live_key" })
    expect(res.status).toBe(200)
    const payload = (await res.json()) as Record<string, unknown>
    expect(payload.connected).toBe(true)
    expect(payload.viewerName).toBe("Ada")

    const [row] = await db
      .select()
      .from(linearConnection)
      .where(eq(linearConnection.orgId, actor.orgId))
      .limit(1)
    expect(row?.status).toBe("connected")
    expect(row?.viewerId).toBe("usr_1")
    expect(row?.token).not.toBe("lin_live_key")
    expect(decryptToken(row?.token)).toBe("lin_live_key")
    expect(row?.webhookToken).toBeTruthy()
  })

  it("rejects a bad key with a 400", async () => {
    const actor = await signUpAndOrg()
    setLinearFetchForTest(async () => new Response("unauthorized", { status: 401 }))
    const res = await postConnect(actor, { apiKey: "lin_bad" })
    expect(res.status).toBe(400)
    const payload = (await res.json()) as { error?: string }
    expect(payload.error).toBe("INVALID_API_KEY")
  })

  it("status reports the connected viewer shape with a webhook url", async () => {
    const actor = await signUpAndOrg()
    await db.insert(linearConnection).values({
      orgId: actor.orgId,
      userId: actor.userId,
      token: encryptToken("lin_k"),
      webhookToken: "wh-token",
      webhookSecret: encryptToken("whsecret"),
      viewerId: "usr_9",
      viewerName: "Grace",
    })
    const res = await linearStatus(
      new Request("http://localhost/api/integrations/linear/status", { headers: actor.headers }),
    )
    const payload = (await res.json()) as Record<string, unknown>
    expect(payload.configured).toBe(true)
    expect(payload.connected).toBe(true)
    expect(payload.viewerName).toBe("Grace")
    expect(payload.webhookConfigured).toBe(true)
    expect(String(payload.webhookUrl)).toContain("token=wh-token")
  })

  const webhookRequest = (token: string, secret: string | null, raw: string, sig?: string) => {
    const headers = new Headers({ "content-type": "application/json" })
    const signature = sig ?? (secret ? createHmac("sha256", secret).update(raw).digest("hex") : "")
    headers.set("linear-signature", signature)
    return new Request(`http://localhost/api/integrations/linear/webhook?token=${token}`, {
      method: "POST",
      headers,
      body: raw,
    })
  }

  it("routes a webhook by the token HEADER as well as the query param", async () => {
    // The status endpoint now hands out a URL with no token in it, so header
    // delivery has to work. `?token=` stays supported (every other test in this
    // file uses it) because already-wired webhooks must keep delivering.
    const actor = await signUpAndOrg()
    await db.insert(linearConnection).values({
      orgId: actor.orgId,
      userId: actor.userId,
      token: encryptToken("lin_k"),
      webhookToken: "wh-hdr",
      webhookSecret: encryptToken("topsecret"),
    })
    const raw = JSON.stringify({ action: "update", type: "Issue", data: { id: "issue-hdr" } })
    const headers = new Headers({ "content-type": "application/json" })
    headers.set("linear-signature", createHmac("sha256", "topsecret").update(raw).digest("hex"))
    headers.set("x-km-webhook-token", "wh-hdr")
    const res = await handleLinearWebhook(
      // No `?token=` at all — the header is the only routing information.
      new Request("http://localhost/api/integrations/linear/webhook", {
        method: "POST",
        headers,
        body: raw,
      }),
    )
    expect(res.status).toBe(200)
  })

  it("rejects a webhook with a bad signature", async () => {
    const actor = await signUpAndOrg()
    await db.insert(linearConnection).values({
      orgId: actor.orgId,
      userId: actor.userId,
      token: encryptToken("lin_k"),
      webhookToken: "wh-1",
      webhookSecret: encryptToken("topsecret"),
    })
    const raw = JSON.stringify({ action: "update", type: "Issue", data: { id: "issue-9" } })
    const res = await handleLinearWebhook(webhookRequest("wh-1", null, raw, "deadbeef"))
    expect(res.status).toBe(401)
    const payload = (await res.json()) as { error?: string }
    expect(payload.error).toBe("INVALID_SIGNATURE")
  })

  it("accepts a signed webhook, queues a re-fetch, and drops a replay", async () => {
    // `beforeEach` disables sync deployment-wide so the connect tests don't call
    // out. The webhook honours that same toggle, so re-enable it here.
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor, {
      webhookToken: "wh-2",
      webhookSecret: encryptToken("topsecret"),
    })
    await issueBinding(connection) // sync on
    // The payload is never trusted as data: only the id routes a re-fetch.
    const raw = JSON.stringify({
      action: "create",
      type: "Issue",
      data: { id: "issue-wh", identifier: "ENG-7", title: "FORGED title" },
    })

    const res = await handleLinearWebhook(webhookRequest("wh-2", "topsecret", raw))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    const replay = await handleLinearWebhook(webhookRequest("wh-2", "topsecret", raw))
    expect(await replay.json()).toEqual({ ok: true, duplicate: true })

    const binding = await issueBinding(connection)
    const jobs = await pool.query<{ payload: { externalId: string } }>(
      `SELECT payload FROM jobs WHERE kind = $1 AND payload->>'bindingId' = $2`,
      [FETCH_JOB, binding.id],
    )
    expect(jobs.rows.map((r) => r.payload.externalId)).toEqual(["issue-wh"])

    // Running the fetch mirrors Linear's CURRENT state, not the webhook body.
    setLinearFetchForTest(async (_input, init) => {
      const { query } = queryOf(init)
      if (query.includes("query Issue("))
        return okData({ issue: issueNode("issue-wh", "ENG-7", "Real title") })
      return new Response("unexpected", { status: 500 })
    })
    await runFetch(binding.id, "issue-wh")
    const tickets = await ticketStates(binding)
    expect(tickets).toEqual([expect.objectContaining({ identifier: "ENG-7", title: "Real title" })])
  })

  it("a fetch of a deleted / archived issue archives its record", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    let archived = false
    setLinearFetchForTest(async (_input, init) => {
      const { query } = queryOf(init)
      if (query.includes("query Issue(")) {
        return okData({
          issue: {
            ...issueNode("issue-del", "ENG-9", "Doomed"),
            archivedAt: archived ? "2026-06-11T00:00:00Z" : null,
          },
        })
      }
      return new Response("unexpected", { status: 500 })
    })
    const binding = await issueBinding(connection)
    await runFetch(binding.id, "issue-del")
    expect(await ticketStates(binding)).toHaveLength(1)
    archived = true
    await runFetch(binding.id, "issue-del")
    expect(await ticketStates(binding)).toHaveLength(0)
  })

  it("write-back: updateLinearIssue calls issueUpdate and re-mirrors the issue", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    await issueBinding(connection) // sync on

    let seenVars: unknown
    setLinearFetchForTest(async (_input, init) => {
      const { query, variables } = queryOf(init)
      if (query.includes("issueUpdate")) {
        seenVars = variables
        return okData({
          issueUpdate: {
            success: true,
            issue: {
              id: "issue-3",
              identifier: "ENG-3",
              title: "Done record",
              state: { name: "Done", type: "completed" },
            },
          },
        })
      }
      return new Response("unexpected", { status: 500 })
    })

    const issue = await updateLinearIssue(connection, "issue-3", { stateId: "state-done" })
    expect(issue?.identifier).toBe("ENG-3")
    expect(seenVars).toEqual({ id: "issue-3", input: { stateId: "state-done" } })

    const binding = await issueBinding(connection)
    expect(await ticketStates(binding)).toEqual([
      expect.objectContaining({ identifier: "ENG-3", title: "Done record", status: "completed" }),
    ])
  })

  it("write-back: closeLinearIssue resolves a completed state then updates", async () => {
    const actor = await signUpAndOrg()
    const [connection] = await db
      .insert(linearConnection)
      .values({
        orgId: actor.orgId,
        userId: actor.userId,
        token: encryptToken("lin_k"),
        webhookToken: randomUUID(),
      })
      .returning()
    if (!connection) throw new Error("missing connection")

    let updateVars: { input?: { stateId?: string } } | undefined
    setLinearFetchForTest(async (_input, init) => {
      const { query, variables } = queryOf(init)
      if (query.includes("issueUpdate")) {
        updateVars = variables as { input?: { stateId?: string } }
        return okData({ issueUpdate: { success: true, issue: { id: "issue-4" } } })
      }
      if (query.includes("states(filter")) {
        return okData({
          issue: { id: "issue-4", team: { states: { nodes: [{ id: "state-completed" }] } } },
        })
      }
      return new Response("unexpected", { status: 500 })
    })

    await closeLinearIssue(connection, "issue-4")
    expect(updateVars?.input?.stateId).toBe("state-completed")
  })
})

describe("Linear sync via the connector", () => {
  const oldEnv = { ...process.env }

  beforeEach(() => {
    process.env.INTEGRATION_ENCRYPTION_KEY =
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
  })

  afterEach(() => {
    setLinearFetchForTest(fetch)
    process.env = { ...oldEnv }
  })

  /** `nodes` per call; records every `filter` the pull sent. */
  const mockIssues = (nodes: () => unknown[], filters: unknown[] = []) =>
    setLinearFetchForTest(async (_input, init) => {
      const { query, variables } = queryOf(init)
      if (query.includes("issues(first")) {
        filters.push((variables as { filter?: unknown })?.filter)
        return okData({
          issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: nodes() },
        })
      }
      return new Response("unexpected", { status: 500 })
    })

  it("mirrors issues into a managed Ticket concept and re-syncs in place", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    let title = "First title"
    const filters: unknown[] = []
    mockIssues(
      () => [
        {
          ...issueNode("i1", "ENG-1", title),
          url: "https://linear.app/x/issue/ENG-1",
          priority: 2,
          assignee: { id: "u1", name: "Ada" },
        },
        { ...issueNode("i2", "ENG-2", "Second"), state: { name: "Done", type: "completed" } },
      ],
      filters,
    )
    const binding = await issueBinding(connection)
    expect(await runPull(binding.id)).toMatchObject({ done: true, applied: 2, failed: 0 })

    const concept = await pool.query<{ name: string; managed_by: string }>(
      `SELECT name, managed_by FROM concepts WHERE id = $1`,
      [binding.conceptId],
    )
    expect(concept.rows[0]).toEqual({ name: "Linear - Ticket", managed_by: "linear" })

    const states = await ticketStates(binding)
    expect(states).toHaveLength(2)
    expect(states.find((s) => s.identifier === "ENG-1")).toMatchObject({
      linearId: "i1",
      title: "First title",
      status: "started",
      assignee: "Ada",
      team: "ENG",
      priority: 2,
    })

    // Second run is incremental (filtered by updatedAt) and updates in place.
    title = "Renamed title"
    await runPull(binding.id)
    expect(filters[0]).toEqual({})
    expect(filters[1]).toMatchObject({ updatedAt: { gte: expect.any(String) } })
    const after = await ticketStates(binding)
    expect(after).toHaveLength(2)
    expect(after.find((s) => s.identifier === "ENG-1")?.title).toBe("Renamed title")
  })

  it("adopts tickets mirrored before links existed (keyed by identifier)", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    mockIssues(() => [issueNode("i1", "ENG-1", "One")])
    const binding = await issueBinding(connection)
    await runPull(binding.id)
    // Pre-connector records: keyed by `identifier` only, no link, no linearId.
    await pool.query(`DELETE FROM integration_link WHERE binding_id = $1`, [binding.id])
    await pool.query(`UPDATE record_versions SET state = state - $2::text WHERE concept_id = $1`, [
      binding.conceptId,
      binding.fieldMap.linearId,
    ])
    await pool.query(`UPDATE integration_binding SET cursor = '{}' WHERE id = $1`, [binding.id])
    await runPull(binding.id)
    expect(await ticketStates(binding)).toEqual([
      expect.objectContaining({ identifier: "ENG-1", linearId: "i1" }),
    ])
  })

  it("a full snapshot archives issues that disappeared from Linear", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    let nodes = [issueNode("i1", "ENG-1", "Keep"), issueNode("i2", "ENG-2", "Gone")]
    mockIssues(() => nodes)
    const binding = await issueBinding(connection)
    await runPull(binding.id)
    nodes = [issueNode("i1", "ENG-1", "Keep")]
    await pool.query(`UPDATE integration_binding SET cursor = '{}' WHERE id = $1`, [binding.id])
    expect(await runPull(binding.id)).toMatchObject({ archived: 1 })
    expect((await ticketStates(binding)).map((s) => s.identifier)).toEqual(["ENG-1"])
  })

  it("browses issues newest first, searching titles case-insensitively", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    const calls: Array<{ query: string; variables: unknown }> = []
    setLinearFetchForTest(async (_input, init) => {
      const q = queryOf(init)
      calls.push(q)
      return okData({
        issues: {
          pageInfo: { hasNextPage: true, endCursor: "cur-2" },
          nodes: [issueNode("i9", "ENG-9", "Login bug")],
        },
      })
    })
    const object = linearConnector.sync!.objects[0]!
    const page = await object.browse!(connection, { search: "login", page: null, limit: 25 })
    expect(page.records.map((r) => r.externalId)).toEqual(["i9"])
    expect(page.nextPage).toBe("cur-2")
    expect(calls[0]!.query).toContain("orderBy: updatedAt")
    expect(calls[0]!.variables).toEqual({
      first: 25,
      after: null,
      filter: { title: { containsIgnoreCase: "login" } },
    })
  })

  it("connecting creates the Issue binding switched off — nothing is imported", async () => {
    const actor = await signUpAndOrg()
    const connection = await insertConnection(actor)
    expect(await linearConnector.connection(connection.id)).not.toBeNull()
    const binding = await ensureBinding(
      linearConnector,
      connection,
      linearConnector.sync!.objects[0]!,
    )
    expect(binding).toMatchObject({ enabled: false, conceptId: null })
    expect(await enqueuePull(binding)).toBeNull()
  })
})
