import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { auth } from "../auth"
import { pool } from "../db"
import { createUserDirect } from "../provision"
import type { ConnectionRef, Connector, ExternalRecord } from "./connector"
import {
  applyRemote,
  FETCH_JOB,
  receiveWebhook,
  registerConnector,
  runFetch,
  runPull,
} from "./sync"
import { enabledBinding } from "./testSupport"

/**
 * The generic sync machinery against an in-memory fake provider: everything a
 * real connector gets for free (provisioning, links, incremental + full pulls,
 * deletions, resume, webhooks → fetch jobs, adoption of pre-link records).
 */

interface Remote {
  id: string
  name: string
  stage: string | null
  updatedAt: number
}

const newOrg = async () => {
  const { userId } = await createUserDirect({
    email: `u-${randomUUID()}@test.dev`,
    password: "password12345",
    name: "Tester",
  })
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  return { orgId: org.id, userId }
}

/** A fake provider: a map of objects, paged 2 at a time, `since` = updatedAt. */
const makeFake = () => {
  const id = `fake-${randomUUID().slice(0, 8)}`
  const store = new Map<string, Remote>()
  let clock = 1
  const put = (r: Omit<Remote, "updatedAt">) => store.set(r.id, { ...r, updatedAt: clock++ })
  const toExt = (r: Remote): ExternalRecord => ({
    externalId: r.id,
    values: { name: r.name, stage: r.stage },
  })
  const connector: Connector<ConnectionRef> = {
    id,
    label: "Fake",
    connection: async () => conn,
    activeConnections: async () => [conn],
    ref: (c) => c,
    sync: {
      objects: [
        {
          type: "deal",
          externalIdKey: "id",
          concept: {
            name: `Fake Deal ${id}`,
            managedBy: id,
            titleFieldKey: "name",
            fields: [
              { key: "id", name: "Fake ID", kind: "text", config: { unique: true } },
              { key: "name", name: "Name", kind: "text" },
              { key: "stage", name: "Stage", kind: "text" },
            ],
          },
          pull: async (_c, { since, page }) => {
            const all = [...store.values()]
              .filter((r) => since === null || r.updatedAt > (since as number))
              .sort((a, b) => a.updatedAt - b.updatedAt)
            const offset = (page as number | null) ?? 0
            const slice = all.slice(offset, offset + 2)
            const more = offset + 2 < all.length
            return {
              records: slice.map(toExt),
              nextPage: more ? offset + 2 : null,
              nextSince: more ? undefined : clock - 1,
            }
          },
          fetchOne: async (_c, externalId) => {
            const r = store.get(externalId)
            return r ? toExt(r) : null
          },
        },
      ],
    },
    webhook: {
      receive: async (_req, raw) => {
        const body = JSON.parse(raw) as { delivery: string; ids: string[] }
        return {
          conn,
          dedupeKey: body.delivery,
          changes: body.ids.map((externalId) => ({ objectType: "deal", externalId })),
        }
      },
    },
  }
  let conn: ConnectionRef = { id: randomUUID(), orgId: "", userId: "" }
  const setConn = (c: ConnectionRef) => {
    conn = c
  }
  registerConnector(connector)
  return { connector, store, put, setConn, conn: () => conn }
}

const setup = async () => {
  const fake = makeFake()
  const { orgId, userId } = await newOrg()
  fake.setConn({ id: randomUUID(), orgId, userId })
  const object = fake.connector.sync!.objects[0]!
  const binding = await enabledBinding(fake.connector, fake.conn(), object)
  return { ...fake, binding, orgId }
}

/** Live records of the binding's concept: external id → { name, stage }, plus archived ones. */
const records = async (conceptId: string, fieldMap: Record<string, string>) => {
  const r = await pool.query<{ state: Record<string, unknown>; archived: boolean }>(
    `SELECT DISTINCT ON (v.record_id) v.state, (rec.archived_at IS NOT NULL) AS archived
       FROM record_versions v JOIN records rec ON rec.id = v.record_id
      WHERE v.concept_id = $1 AND v.archived_at IS NULL
      ORDER BY v.record_id, v.version_seq DESC`,
    [conceptId],
  )
  const live: Record<string, { name: unknown; stage: unknown }> = {}
  const archived: string[] = []
  for (const { state, archived: gone } of r.rows) {
    const id = String(state[fieldMap.id!])
    if (gone) archived.push(id)
    else live[id] = { name: state[fieldMap.name!] ?? null, stage: state[fieldMap.stage!] ?? null }
  }
  return { live, archived: archived.sort() }
}

describe("generic sync", () => {
  it("provisions the managed concept and pins its field ids on the binding", async () => {
    const { binding } = await setup()
    expect(binding.conceptId).toBeTruthy()
    expect(Object.keys(binding.fieldMap).sort()).toEqual(["id", "name", "stage"])
    const managed = await pool.query<{ managed_by: string }>(
      `SELECT managed_by FROM concepts WHERE id = $1`,
      [binding.conceptId],
    )
    expect(managed.rows[0]?.managed_by).toBe(binding.connector)
  })

  it("full pull mirrors every object across pages; incremental applies only changes", async () => {
    const { binding, put, store } = await setup()
    put({ id: "d1", name: "Acme", stage: "lead" })
    put({ id: "d2", name: "Globex", stage: "won" })
    put({ id: "d3", name: "Initech", stage: null })

    expect(await runPull(binding.id)).toMatchObject({ done: true, applied: 3, failed: 0 })
    const first = await records(binding.conceptId!, binding.fieldMap)
    expect(first.live).toEqual({
      d1: { name: "Acme", stage: "lead" },
      d2: { name: "Globex", stage: "won" },
      d3: { name: "Initech", stage: null },
    })

    // A remote edit and a remote clear; d3 untouched.
    store.set("d1", { ...store.get("d1")!, stage: "won", updatedAt: 100 })
    put({ id: "d2", name: "Globex", stage: null })
    const inc = await runPull(binding.id)
    expect(inc).toMatchObject({ done: true, applied: 2 })
    const second = await records(binding.conceptId!, binding.fieldMap)
    expect(second.live.d1).toEqual({ name: "Acme", stage: "won" })
    expect(second.live.d2).toEqual({ name: "Globex", stage: null })
    // No duplicate records: one per object.
    expect(Object.keys(second.live).sort()).toEqual(["d1", "d2", "d3"])
  })

  it("a full snapshot archives what vanished upstream; a reappearance restores it", async () => {
    const { binding, put, store } = await setup()
    put({ id: "a", name: "A", stage: null })
    put({ id: "b", name: "B", stage: null })
    await runPull(binding.id)
    store.delete("b")
    await pool.query(`UPDATE integration_binding SET cursor = '{}' WHERE id = $1`, [binding.id])
    expect(await runPull(binding.id)).toMatchObject({ archived: 1 })
    expect((await records(binding.conceptId!, binding.fieldMap)).archived).toEqual(["b"])

    put({ id: "b", name: "B again", stage: null })
    await runFetch(binding.id, "b")
    const after = await records(binding.conceptId!, binding.fieldMap)
    expect(after.archived).toEqual([])
    expect(after.live.b).toEqual({ name: "B again", stage: null })
  })

  it("an empty snapshot over linked records archives nothing (glitch guard)", async () => {
    const { binding, put, store } = await setup()
    put({ id: "x", name: "X", stage: null })
    await runPull(binding.id)
    store.clear()
    await pool.query(`UPDATE integration_binding SET cursor = '{}' WHERE id = $1`, [binding.id])
    expect(await runPull(binding.id)).toMatchObject({ archived: 0 })
    expect(Object.keys((await records(binding.conceptId!, binding.fieldMap)).live)).toEqual(["x"])
    const b = await pool.query<{ last_error: string }>(
      `SELECT last_error FROM integration_binding WHERE id = $1`,
      [binding.id],
    )
    expect(b.rows[0]?.last_error).toMatch(/returned nothing/)
  })

  it("a pull out of time budget resumes from its saved page", async () => {
    const { binding, put } = await setup()
    for (const n of [1, 2, 3, 4, 5]) put({ id: `p${n}`, name: `P${n}`, stage: null })
    const first = await runPull(binding.id, 0)
    expect(first).toMatchObject({ done: false, applied: 2 })
    const rest = await runPull(binding.id)
    expect(rest).toMatchObject({ done: true, applied: 3 })
    expect(Object.keys((await records(binding.conceptId!, binding.fieldMap)).live).length).toBe(5)
  })

  it("every synced write is stamped via the connector, attributed to the connecting member", async () => {
    const { binding, put, store, conn } = await setup()
    put({ id: "v1", name: "Acme", stage: "lead" })
    await runPull(binding.id)
    store.delete("v1")
    await runFetch(binding.id, "v1")
    const ev = await pool.query<{ event_type: string; actor: string; via: string | null }>(
      `SELECT e.event_type, e.actor, e.via FROM events e
        WHERE e.subject_id IN (SELECT id FROM record_versions WHERE concept_id = $1
                               UNION SELECT id FROM records WHERE concept_id = $1)
        ORDER BY e.id`,
      [binding.conceptId],
    )
    expect(ev.rows.map((r) => r.event_type)).toEqual(
      expect.arrayContaining(["RecordVersionCreated", "RecordArchived"]),
    )
    for (const row of ev.rows) {
      expect(row.via).toBe(binding.connector)
      expect(row.actor).toBe(conn().userId)
    }
  })

  it("a fetch of a deleted object archives its record", async () => {
    const { binding, put, store } = await setup()
    put({ id: "z", name: "Z", stage: null })
    await runPull(binding.id)
    store.delete("z")
    await runFetch(binding.id, "z")
    expect((await records(binding.conceptId!, binding.fieldMap)).archived).toEqual(["z"])
  })

  it("adopts a pre-existing record holding the external id instead of duplicating it", async () => {
    const { binding, conn } = await setup()
    // What every connector wrote before links existed: a record keyed only by its id field.
    await applyRemote(binding, conn(), { externalId: "legacy", values: { name: "Old" } })
    await pool.query(`DELETE FROM integration_link WHERE binding_id = $1`, [binding.id])
    await applyRemote(binding, conn(), { externalId: "legacy", values: { name: "New" } })
    const all = await records(binding.conceptId!, binding.fieldMap)
    expect(all.live).toEqual({ legacy: { name: "New", stage: null } })
  })

  it("a webhook queues one fetch per changed object and drops redeliveries", async () => {
    const { connector, binding } = await setup()
    const delivery = randomUUID()
    const post = () =>
      receiveWebhook(
        connector,
        new Request("http://x/hook", {
          method: "POST",
          body: JSON.stringify({ delivery, ids: ["w1", "w2"] }),
        }),
      )
    expect(await (await post()).json()).toEqual({ ok: true })
    expect(await (await post()).json()).toEqual({ ok: true, duplicate: true })
    const jobs = await pool.query<{ payload: { externalId: string } }>(
      `SELECT payload FROM jobs WHERE kind = $1 AND payload->>'bindingId' = $2 ORDER BY id`,
      [FETCH_JOB, binding.id],
    )
    expect(jobs.rows.map((r) => r.payload.externalId)).toEqual(["w1", "w2"])
  })
})
