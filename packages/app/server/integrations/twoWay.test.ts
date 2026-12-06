import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { auth } from "../auth"
import { pool } from "../db"
import { createUserDirect } from "../provision"
import { runEngine, systemScope } from "../runtime"
import { createRecord, updateRecord } from "../use-cases"
import type { ConnectionRef, Connector, ExternalRecord } from "./connector"
import { ensureBinding, registerConnector, runPull } from "./sync"
import { handleSyncRoute } from "./syncRoutes"
import { enabledBinding } from "./testSupport"
import {
  listConflicts,
  PUSH_JOB,
  recordSyncState,
  resolveConflict,
  runPush,
  setBindingMode,
} from "./twoWay"

/**
 * Two-way sync against an in-memory provider: local edits are saved first and
 * pushed later (surviving an outage), pulls never revert an unpushed edit, and a
 * field both sides changed is flagged, not overwritten.
 */

interface Remote {
  id: string
  name: string
  stage: string | null
  owner: string | null
  updatedAt: number
}

const cookieHeader = (res: Response): string =>
  (res.headers.get("set-cookie") ?? "")
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")

/** A fresh org; `headers` carry its owner's signed-in session. */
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

const makeFake = (opts: { canPush?: boolean } = {}) => {
  const id = `fake2-${randomUUID().slice(0, 8)}`
  const store = new Map<string, Remote>()
  let clock = 1
  let down = false
  const updates: Array<{ id: string; changes: Record<string, unknown> }> = []
  const put = (r: Omit<Remote, "updatedAt">) => store.set(r.id, { ...r, updatedAt: clock++ })
  const conns = new Map<string, ConnectionRef>()
  const toExt = (r: Remote): ExternalRecord => ({
    externalId: r.id,
    values: { name: r.name, stage: r.stage, owner: r.owner },
  })
  const offline = () => {
    if (down) throw Object.assign(new Error("provider unreachable"), { status: 503 })
  }
  let conn: ConnectionRef = { id: randomUUID(), orgId: "", userId: "" }
  const connector: Connector<ConnectionRef> = {
    id,
    label: "Fake CRM",
    // Every connection set up is kept: bindings resolve their owner through it.
    connection: async (cid) => conns.get(cid) ?? null,
    activeConnections: async () => [conn],
    ref: (c) => c,
    sync: {
      objects: [
        {
          type: "deal",
          externalIdKey: "id",
          concept: {
            name: `Fake2 Deal ${id}`,
            managedBy: id,
            titleFieldKey: "name",
            fields: [
              { key: "id", name: "Fake ID", kind: "text", config: { unique: true } },
              { key: "name", name: "Name", kind: "text" },
              { key: "stage", name: "Stage", kind: "text" },
              { key: "owner", name: "Owner", kind: "text" },
            ],
          },
          pull: async () => {
            offline()
            return { records: [...store.values()].map(toExt), nextPage: null, nextSince: null }
          },
          fetchOne: async (_c, externalId) => {
            offline()
            const r = store.get(externalId)
            return r ? toExt(r) : null
          },
          push:
            opts.canPush === false
              ? undefined
              : {
                  // `owner` is provider-owned: read-only even in two-way.
                  writable: ["name", "stage"],
                  create: async (_c, values) => {
                    offline()
                    const r = {
                      id: `new-${clock}`,
                      name: String(values.name ?? ""),
                      stage: (values.stage as string | null) ?? null,
                      owner: "provider",
                    }
                    put(r)
                    return toExt(store.get(r.id)!)
                  },
                  update: async (_c, externalId, changes) => {
                    offline()
                    updates.push({ id: externalId, changes: { ...changes } })
                    const r = store.get(externalId)!
                    put({ ...r, ...(changes as Partial<Remote>) })
                    return toExt(store.get(externalId)!)
                  },
                },
        },
      ],
    },
  }
  registerConnector(connector)
  return {
    connector,
    store,
    put,
    updates,
    setDown: (v: boolean) => {
      down = v
    },
    setConn: (c: ConnectionRef) => {
      conn = c
      conns.set(c.id, c)
    },
    conn: () => conn,
  }
}

const setup = async (opts: { canPush?: boolean; mode?: "one_way" | "two_way" } = {}) => {
  const fake = makeFake(opts)
  const { orgId, userId, headers } = await newOrg()
  fake.setConn({ id: randomUUID(), orgId, userId })
  const object = fake.connector.sync!.objects[0]!
  let binding = await enabledBinding(fake.connector, fake.conn(), object)
  if (opts.mode !== "one_way") binding = (await setBindingMode(orgId, binding.id, "two_way"))!
  const scope = systemScope(orgId, userId)
  const f = (key: string) => binding.fieldMap[key]!
  /** The record's newest version for an external id. */
  const head = async (externalId: string) => {
    const r = await pool.query<{
      id: string
      record_id: string
      version: number
      state: Record<string, unknown>
      archived: boolean
    }>(
      `SELECT v.id, v.record_id, v.version, v.state, (rec.archived_at IS NOT NULL) AS archived
         FROM record_versions v JOIN records rec ON rec.id = v.record_id
        WHERE v.concept_id = $1 AND v.state->>$2 = $3 AND v.archived_at IS NULL
        ORDER BY v.version_seq DESC LIMIT 1`,
      [binding.conceptId, f("id"), externalId],
    )
    return r.rows[0]!
  }
  const edit = async (externalId: string, patch: Record<string, unknown>) => {
    const h = await head(externalId)
    const byId = Object.fromEntries(Object.entries(patch).map(([k, v]) => [f(k), v]))
    return runEngine(scope, updateRecord(h.id, Number(h.version), byId))
  }
  const linkOf = async (recordId: string) =>
    (
      await pool.query<{ id: string; external_id: string | null }>(
        `SELECT id, external_id FROM integration_link WHERE binding_id = $1 AND record_id = $2`,
        [binding.id, recordId],
      )
    ).rows[0]!
  const push = async (externalId: string) => {
    const h = await head(externalId)
    return runPush(binding.id, (await linkOf(h.record_id)).id)
  }
  return { ...fake, binding, orgId, scope, f, head, edit, push, linkOf, headers }
}

describe("two-way sync", () => {
  it("a local edit is saved at once, queued, and pushed — only the changed field", async () => {
    const t = await setup()
    t.put({ id: "d1", name: "Acme", stage: "lead", owner: "ann" })
    await runPull(t.binding.id)

    const res = await t.edit("d1", { stage: "won" })
    expect(res.ok).toBe(true)
    expect((await t.head("d1")).state[t.f("stage")]).toBe("won")
    const jobs = await pool.query(`SELECT 1 FROM jobs WHERE kind = $1 AND org_id = $2`, [
      PUSH_JOB,
      t.orgId,
    ])
    expect(jobs.rowCount).toBe(1)
    expect(
      (await recordSyncState(t.orgId, (await t.head("d1")).record_id)).pendingFieldIds,
    ).toEqual([t.f("stage")])

    expect(await t.push("d1")).toMatchObject({ pushed: ["stage"], conflicts: [] })
    expect(t.updates).toEqual([{ id: "d1", changes: { stage: "won" } }])
    expect(t.store.get("d1")?.stage).toBe("won")
    expect(
      (await recordSyncState(t.orgId, (await t.head("d1")).record_id)).pendingFieldIds,
    ).toEqual([])
    // Nothing left: a second run is a no-op.
    expect(await t.push("d1")).toMatchObject({ pushed: [] })
  })

  it("while the provider is down the edit waits; a pull meanwhile doesn't revert it", async () => {
    const t = await setup()
    t.put({ id: "d1", name: "Acme", stage: "lead", owner: "ann" })
    await runPull(t.binding.id)
    await t.edit("d1", { name: "Acme Corp" })

    t.setDown(true)
    await expect(t.push("d1")).rejects.toThrow(/unreachable/)
    expect((await t.head("d1")).state[t.f("name")]).toBe("Acme Corp")

    t.setDown(false)
    // A remote change to ANOTHER field arrives before the push goes out.
    t.put({ ...t.store.get("d1")!, owner: "bob" })
    await runPull(t.binding.id)
    const mid = (await t.head("d1")).state
    expect(mid[t.f("name")]).toBe("Acme Corp") // pending → untouched by the pull
    expect(mid[t.f("owner")]).toBe("bob")

    expect(await t.push("d1")).toMatchObject({ pushed: ["name"], conflicts: [] })
    expect(t.store.get("d1")?.name).toBe("Acme Corp")
  })

  it("a field both sides changed is flagged; remote wins on the record; others still push", async () => {
    const t = await setup()
    t.put({ id: "d1", name: "Acme", stage: "lead", owner: "ann" })
    await runPull(t.binding.id)
    await t.edit("d1", { stage: "won", name: "Acme Corp" })
    t.put({ ...t.store.get("d1")!, stage: "lost" }) // edited upstream meanwhile

    expect(await t.push("d1")).toMatchObject({ pushed: ["name"], conflicts: ["stage"] })
    expect(t.store.get("d1")).toMatchObject({ name: "Acme Corp", stage: "lost" })
    const h = await t.head("d1")
    expect(h.state[t.f("stage")]).toBe("lost")

    const [conflict] = await listConflicts(t.orgId, { recordId: h.record_id })
    expect(conflict).toMatchObject({
      kind: "field",
      fieldId: t.f("stage"),
      localValue: "won",
      remoteValue: "lost",
      baseValue: "lead",
    })
    expect(await resolveConflict(t.orgId, conflict!.id, "remote", "someone")).not.toBeNull()
    expect(await listConflicts(t.orgId, { recordId: h.record_id })).toEqual([])
  })

  it("an edit to an object deleted upstream is kept as a conflict; the record follows the delete", async () => {
    const t = await setup()
    t.put({ id: "d1", name: "Acme", stage: "lead", owner: null })
    await runPull(t.binding.id)
    const recordId = (await t.head("d1")).record_id
    await t.edit("d1", { stage: "won" })
    t.store.delete("d1")
    await t.push("d1")
    expect((await t.head("d1")).archived).toBe(true)
    const [conflict] = await listConflicts(t.orgId, { recordId })
    expect(conflict).toMatchObject({ kind: "deleted", localValue: { [t.f("stage")]: "won" } })
  })

  it("a record created locally is created upstream by the push and linked to it", async () => {
    const t = await setup()
    const res = await runEngine(
      t.scope,
      createRecord(t.binding.conceptId!, { [t.f("name")]: "Initech", [t.f("stage")]: "lead" }),
    )
    if (!res.ok) throw new Error(JSON.stringify(res))
    const link = await t.linkOf(res.data.recordId)
    expect(link.external_id).toBeNull()

    const out = await runPush(t.binding.id, link.id)
    expect(out.created).toBeTruthy()
    expect(t.store.get(out.created!)).toMatchObject({ name: "Initech", stage: "lead" })
    expect((await t.linkOf(res.data.recordId)).external_id).toBe(out.created)
    // The provider's own values (its id, owner) came back onto the same record.
    const h = await t.head(out.created!)
    expect(h.record_id).toBe(res.data.recordId)
    expect(h.state[t.f("owner")]).toBe("provider")
    // And the next pull doesn't mint a duplicate.
    await runPull(t.binding.id)
    const n = await pool.query(
      `SELECT DISTINCT record_id FROM record_versions WHERE concept_id = $1 AND archived_at IS NULL`,
      [t.binding.conceptId],
    )
    expect(n.rowCount).toBe(1)
  })

  it("read-only stays read-only: one-way bindings, and provider-owned fields in two-way", async () => {
    const oneWay = await setup({ mode: "one_way" })
    oneWay.put({ id: "d1", name: "Acme", stage: "lead", owner: "ann" })
    await runPull(oneWay.binding.id)
    expect(await oneWay.edit("d1", { stage: "won" })).toMatchObject({
      ok: false,
      code: "MANAGED_READONLY",
    })
    expect(
      await runEngine(oneWay.scope, createRecord(oneWay.binding.conceptId!, {})),
    ).toMatchObject({ ok: false, code: "MANAGED_READONLY" })

    const twoWay = await setup()
    twoWay.put({ id: "d1", name: "Acme", stage: "lead", owner: "ann" })
    await runPull(twoWay.binding.id)
    expect(await twoWay.edit("d1", { owner: "me" })).toMatchObject({
      ok: false,
      code: "MANAGED_READONLY",
    })
    const jobs = await pool.query(`SELECT 1 FROM jobs WHERE kind = $1 AND org_id = $2`, [
      PUSH_JOB,
      twoWay.orgId,
    ])
    expect(jobs.rowCount).toBe(0)
  })

  it("two-way can only be switched on where the connector can push", async () => {
    const t = await setup({ canPush: false, mode: "one_way" })
    await expect(setBindingMode(t.orgId, t.binding.id, "two_way")).rejects.toThrow(/two-way/)
  })
})

/** Another sign-in of `orgId`, as a plain member. */
const addMember = async (orgId: string) => {
  const email = `m-${randomUUID()}@test.dev`
  const password = "password12345"
  const { userId } = await createUserDirect({ email, password, name: "Member" })
  await auth.api.addMember({ body: { userId, role: "member", organizationId: orgId } })
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
  const headers = new Headers({ cookie: cookieHeader(signIn) })
  await auth.api.setActiveOrganization({ body: { organizationId: orgId }, headers })
  return { userId, headers }
}

describe("sync routes", () => {
  const call = async (
    headers: Headers | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const h = new Headers(headers ?? undefined)
    if (body !== undefined) h.set("content-type", "application/json")
    const url = `http://localhost/api/integrations/sync/${path}`
    const res = await handleSyncRoute(
      new Request(url, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      new URL(url).pathname.split("/").filter(Boolean),
    )
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  it("a member sets up and enables their own connection's binding, not anyone else's", async () => {
    const t = await setup({ mode: "one_way" })
    const member = await addMember(t.orgId)
    t.setConn({ id: randomUUID(), orgId: t.orgId, userId: member.userId })
    const object = t.connector.sync!.objects[0]!
    const own = await ensureBinding(t.connector, t.conn(), object)
    expect(own).toMatchObject({ enabled: false, conceptId: null })

    // A member lists only their own bindings; an admin sees all, with whose.
    const mine = await call(member.headers, "GET", "bindings")
    expect((mine.body.bindings as Array<{ id: string }>).map((b) => b.id)).toEqual([own.id])
    const all = await call(t.headers, "GET", "bindings")
    expect(all.body.bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: own.id, enabled: false, mine: false, ownerName: "Member" }),
        expect.objectContaining({ id: t.binding.id, enabled: true, mine: true }),
      ]),
    )

    expect((await call(member.headers, "POST", `bindings/${own.id}/sync`)).status).toBe(409)
    expect((await call(member.headers, "GET", `bindings/${t.binding.id}/scope`)).status).toBe(403)
    expect(
      (await call(member.headers, "PUT", `bindings/${t.binding.id}/enabled`, { enabled: false }))
        .status,
    ).toBe(403)
    // Mapping into one of the org's concepts is org configuration.
    expect(
      (
        await call(member.headers, "PUT", `bindings/${own.id}/mapping`, {
          conceptId: t.binding.conceptId,
          fieldMap: {},
          matchKey: null,
        })
      ).status,
    ).toBe(403)

    const on = await call(member.headers, "PUT", `bindings/${own.id}/enabled`, { enabled: true })
    expect(on.status).toBe(200)
    const after = await call(member.headers, "GET", "bindings")
    expect(after.body.bindings).toEqual([expect.objectContaining({ id: own.id, enabled: true })])
    expect((await call(member.headers, "POST", `bindings/${own.id}/sync`)).status).toBe(200)
  })

  it("lists bindings with health; resolves a conflict keeping mine via the write path", async () => {
    const t = await setup()
    t.put({ id: "d1", name: "Acme", stage: "lead", owner: "ann" })
    await runPull(t.binding.id)
    await t.edit("d1", { stage: "won" })
    t.put({ ...t.store.get("d1")!, stage: "lost" })
    await t.push("d1")
    const recordId = (await t.head("d1")).record_id

    expect((await call(null, "GET", "bindings")).status).toBe(401)
    const bindings = await call(t.headers, "GET", "bindings")
    expect(bindings.status).toBe(200)
    expect(bindings.body.bindings).toEqual([
      expect.objectContaining({
        id: t.binding.id,
        mode: "two_way",
        canTwoWay: true,
        pendingRecords: 0,
        openConflicts: 1,
      }),
    ])

    const listed = await call(t.headers, "GET", "conflicts")
    const [conflict] = listed.body.conflicts as Array<Record<string, unknown>>
    expect(conflict).toMatchObject({
      recordId,
      fieldName: "Stage",
      recordTitle: "Acme",
      localValue: "won",
      remoteValue: "lost",
    })
    const state = await call(t.headers, "GET", `records/${recordId}`)
    expect(state.body).toMatchObject({ pendingFieldIds: [], pendingCreate: false })
    expect(state.body.conflicts).toHaveLength(1)

    expect(
      (await call(t.headers, "POST", `conflicts/${conflict!.id}/resolve`, { keep: "nope" })).status,
    ).toBe(400)
    const kept = await call(t.headers, "POST", `conflicts/${conflict!.id}/resolve`, {
      keep: "local",
    })
    expect(kept).toMatchObject({ status: 200, body: { ok: true } })
    expect((await t.head("d1")).state[t.f("stage")]).toBe("won")
    expect((await call(t.headers, "GET", "conflicts")).body.conflicts).toEqual([])
    // Re-applied as an ordinary edit → queued, then pushed like any other.
    expect(await t.push("d1")).toMatchObject({ pushed: ["stage"], conflicts: [] })
    expect(t.store.get("d1")?.stage).toBe("won")
  })

  it("switches mode, refuses two-way where unsupported, and hides other orgs' bindings", async () => {
    const t = await setup({ mode: "one_way" })
    const other = await setup({ canPush: false, mode: "one_way" })
    expect(
      (await call(t.headers, "POST", `bindings/${t.binding.id}/mode`, { mode: "two_way" })).status,
    ).toBe(200)
    const row = await pool.query<{ mode: string }>(
      `SELECT mode FROM integration_binding WHERE id = $1`,
      [t.binding.id],
    )
    expect(row.rows[0]?.mode).toBe("two_way")
    expect(
      (await call(other.headers, "POST", `bindings/${other.binding.id}/mode`, { mode: "two_way" }))
        .status,
    ).toBe(400)
    expect((await call(t.headers, "POST", `bindings/${other.binding.id}/sync`)).status).toBe(404)
  })

  it("lists dead sync jobs and re-queues one", async () => {
    const t = await setup()
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO jobs (org_id, kind, payload, status, attempts, max_attempts, last_error, finished_at)
       VALUES ($1, $2, '{}'::jsonb, 'dead', 25, 25, 'boom', now()) RETURNING id`,
      [t.orgId, PUSH_JOB],
    )
    const jobId = Number(inserted.rows[0]!.id)
    const jobs = await call(t.headers, "GET", "jobs")
    expect(jobs.body.jobs).toEqual([expect.objectContaining({ id: jobId, lastError: "boom" })])
    expect((await call(t.headers, "POST", `jobs/${jobId}/retry`)).status).toBe(200)
    expect((await call(t.headers, "GET", "jobs")).body.jobs).toEqual([])
  })
})
