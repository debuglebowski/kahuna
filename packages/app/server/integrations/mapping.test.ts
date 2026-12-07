import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { auth } from "../auth"
import { pool } from "../db"
import { createUserDirect } from "../provision"
import { runEngine, systemScope } from "../runtime"
import { createRecord, updateRecord } from "../use-cases"
import type { ConnectionRef, Connector, ExternalRecord } from "./connector"
import { MappingInvalid, mappingView, saveMapping } from "./mapping"
import { provisionConcept } from "./records"
import { bindingById, registerConnector, runPull } from "./sync"
import { enabledBinding } from "./testSupport"
import { runPush, setBindingMode } from "./twoWay"

/**
 * Mapping a synced object onto a member's OWN concept: only mapped fields sync,
 * existing records are linked by the match key, the lock is per linked record,
 * and a remote deletion unlinks instead of archiving the member's record.
 */

interface Remote {
  id: string
  name: string
  domain: string | null
  size: number | null
  tier: string | null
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

const setup = async () => {
  const id = `fakemap-${randomUUID().slice(0, 8)}`
  const store = new Map<string, Remote>()
  const toExt = (r: Remote): ExternalRecord => ({
    externalId: r.id,
    values: { name: r.name, domain: r.domain, size: r.size, tier: r.tier },
  })
  const { orgId, userId } = await newOrg()
  const conn: ConnectionRef = { id: randomUUID(), orgId, userId }
  const created: Array<Record<string, unknown>> = []
  const connector: Connector<ConnectionRef> = {
    id,
    label: "Fake CRM",
    connection: async () => conn,
    activeConnections: async () => [conn],
    ref: (c) => c,
    sync: {
      objects: [
        {
          type: "company",
          externalIdKey: "crmId",
          concept: {
            name: `Fake Company ${id}`,
            managedBy: id,
            titleFieldKey: "name",
            fields: [
              { key: "name", name: "Name", kind: "text" },
              { key: "domain", name: "Domain", kind: "text" },
              { key: "size", name: "Size", kind: "number" },
              { key: "tier", name: "Tier", kind: "enum", config: { options: ["a", "b"] } },
              { key: "owner", name: "Owner", kind: "user" },
              { key: "crmId", name: "CRM ID", kind: "text", config: { unique: true } },
            ],
          },
          pull: async () => ({ records: [...store.values()].map(toExt), nextPage: null }),
          fetchOne: async (_c, ext) => (store.has(ext) ? toExt(store.get(ext)!) : null),
          push: {
            writable: ["name", "domain"],
            create: async (_c, values) => {
              created.push({ ...values })
              const r = {
                id: `new-${created.length}`,
                name: String(values.name),
                domain: (values.domain as string | null) ?? null,
                size: null,
                tier: null,
              }
              store.set(r.id, r)
              return toExt(r)
            },
            update: async (_c, ext, changes) => {
              store.set(ext, { ...store.get(ext)!, ...(changes as Partial<Remote>) })
              return toExt(store.get(ext)!)
            },
          },
        },
      ],
    },
  }
  registerConnector(connector)
  const object = connector.sync!.objects[0]!
  const binding = await enabledBinding(connector, conn, object)
  const scope = systemScope(orgId, userId)

  // The member's own Company concept, with records predating the integration.
  const mine = await provisionConcept(scope, {
    name: `My Companies ${id}`,
    titleFieldKey: "title",
    fields: [
      { key: "title", name: "Title", kind: "text" },
      { key: "website", name: "Website", kind: "text" },
      { key: "headcount", name: "Headcount", kind: "number" },
      { key: "notes", name: "Notes", kind: "text" },
      { key: "segment", name: "Segment", kind: "enum", config: { options: ["a"] } },
      { key: "lead", name: "Lead", kind: "user" },
    ],
  })
  const f = mine.fieldMap
  const make = async (values: Record<string, unknown>) => {
    const res = await runEngine(scope, createRecord(mine.conceptId, values))
    if (!res.ok) throw new Error(JSON.stringify(res))
    return res.data.recordId
  }
  const head = async (recordId: string) =>
    (
      await pool.query<{ id: string; version: number; state: Record<string, unknown> }>(
        `SELECT id, version, state FROM record_versions WHERE record_id = $1
          ORDER BY version_seq DESC LIMIT 1`,
        [recordId],
      )
    ).rows[0]!
  const edit = async (recordId: string, patch: Record<string, unknown>) => {
    const h = await head(recordId)
    return runEngine(scope, updateRecord(h.id, Number(h.version), patch))
  }
  const records = async () =>
    (
      await pool.query<{ record_id: string; state: Record<string, unknown>; archived: boolean }>(
        `SELECT DISTINCT ON (v.record_id) v.record_id, v.state,
                (rec.archived_at IS NOT NULL) AS archived
           FROM record_versions v JOIN records rec ON rec.id = v.record_id
          WHERE v.concept_id = $1 AND v.archived_at IS NULL
          ORDER BY v.record_id, v.version_seq DESC`,
        [mine.conceptId],
      )
    ).rows
  const mapToMine = (matchKey: string | null = "domain") =>
    saveMapping(orgId, binding.id, {
      conceptId: mine.conceptId,
      fieldMap: { name: f.title!, domain: f.website!, size: f.headcount! },
      matchKey,
    })
  return { orgId, store, binding, mine, f, make, head, edit, records, mapToMine, created }
}

const code = async (p: Promise<unknown>) => {
  try {
    await p
    return "ok"
  } catch (e) {
    if (e instanceof MappingInvalid) return e.code
    throw e
  }
}

describe("mapping onto a member's concept", () => {
  it("links existing records by the match key, creates the rest, syncs only mapped fields", async () => {
    const t = await setup()
    const acme = await t.make({ [t.f.title!]: "Acme (ours)", [t.f.website!]: "ACME.com" })
    t.store.set("x1", { id: "x1", name: "Acme", domain: "acme.com", size: 50, tier: "a" })
    t.store.set("x2", { id: "x2", name: "Globex", domain: "globex.com", size: null, tier: null })

    const view = await mappingView(t.orgId, t.binding.id)
    const target = view!.concepts.find((c) => c.id === t.mine.conceptId)!
    // Kinds must agree: the enum source fits text, but not an enum lacking "b".
    expect(target.fields.find((x) => x.name === "Headcount")!.accepts).toEqual(["size"])
    expect(target.fields.find((x) => x.name === "Segment")!.accepts).toEqual([])
    expect(target.fields.find((x) => x.name === "Notes")!.accepts).toContain("tier")
    // A member field takes a member field (and nothing else).
    expect(target.fields.find((x) => x.name === "Lead")!.accepts).toEqual(["owner"])

    await t.mapToMine()
    await runPull(t.binding.id)
    const rows = await t.records()
    expect(rows).toHaveLength(2)
    const linked = rows.find((r) => r.record_id === acme)!
    expect(linked.state[t.f.title!]).toBe("Acme")
    expect(linked.state[t.f.headcount!]).toBe(50)
    expect(linked.state[t.f.notes!] ?? null).toBeNull()
    expect(rows.find((r) => r.record_id !== acme)!.state[t.f.title!]).toBe("Globex")
    expect((await mappingView(t.orgId, t.binding.id))!.conceptId).toBe(t.mine.conceptId)
  })

  it("locks mapped fields per linked record; unlinked records and other fields stay editable", async () => {
    const t = await setup()
    const ours = await t.make({ [t.f.title!]: "Only here" })
    t.store.set("x1", { id: "x1", name: "Acme", domain: "acme.com", size: 5, tier: null })
    await t.mapToMine()
    await runPull(t.binding.id)
    const synced = (await t.records()).find((r) => r.record_id !== ours)!.record_id

    expect(await t.edit(synced, { [t.f.title!]: "Renamed" })).toMatchObject({
      ok: false,
      code: "MANAGED_READONLY",
    })
    expect((await t.edit(synced, { [t.f.notes!]: "a note" })).ok).toBe(true)
    expect((await t.edit(ours, { [t.f.title!]: "Still mine" })).ok).toBe(true)
    // Creating records in the member's concept is unaffected.
    expect(
      (await runEngine(systemScope(t.orgId, "x"), createRecord(t.mine.conceptId, {}))).ok,
    ).toBe(true)
  })

  it("a remote deletion unlinks the member's record instead of archiving it", async () => {
    const t = await setup()
    t.store.set("x1", { id: "x1", name: "Acme", domain: "acme.com", size: 5, tier: null })
    // A second object stays: an EMPTY snapshot is never trusted to delete anything.
    t.store.set("x2", { id: "x2", name: "Globex", domain: null, size: null, tier: null })
    await t.mapToMine()
    await runPull(t.binding.id)
    const row = (await t.records()).find((r) => r.state[t.f.title!] === "Acme")
    t.store.delete("x1")
    await pool.query(`UPDATE integration_binding SET cursor = '{}'::jsonb WHERE id = $1`, [
      t.binding.id,
    ])
    await runPull(t.binding.id)
    const after = (await t.records()).find((r) => r.record_id === row!.record_id)
    expect(after).toMatchObject({ record_id: row!.record_id, archived: false })
    // No longer synced → editable again.
    const kept = await t.edit(row!.record_id, { [t.f.title!]: "Kept" })
    expect(kept).toMatchObject({ ok: true })
  })

  it("two-way: edits to mapped writable fields push; local creates are created upstream", async () => {
    const t = await setup()
    t.store.set("x1", { id: "x1", name: "Acme", domain: "acme.com", size: 5, tier: null })
    await t.mapToMine()
    await runPull(t.binding.id)
    await setBindingMode(t.orgId, t.binding.id, "two_way")
    const [row] = await t.records()
    expect((await t.edit(row!.record_id, { [t.f.title!]: "Acme Corp" })).ok).toBe(true)
    // `size` is mapped but read-only upstream.
    expect((await t.edit(row!.record_id, { [t.f.headcount!]: 9 })).ok).toBe(false)
    const link = await pool.query<{ id: string }>(
      `SELECT id FROM integration_link WHERE binding_id = $1 AND record_id = $2`,
      [t.binding.id, row!.record_id],
    )
    expect(await runPush(t.binding.id, link.rows[0]!.id)).toMatchObject({ pushed: ["name"] })
    expect(t.store.get("x1")!.name).toBe("Acme Corp")

    const fresh = await t.make({ [t.f.title!]: "Initech", [t.f.website!]: "initech.com" })
    const newLink = await pool.query<{ id: string }>(
      `SELECT id FROM integration_link WHERE binding_id = $1 AND record_id = $2`,
      [t.binding.id, fresh],
    )
    await runPush(t.binding.id, newLink.rows[0]!.id)
    expect(t.created).toEqual([{ name: "Initech", domain: "initech.com" }])
  })

  it("refuses mappings that would break the sync", async () => {
    const t = await setup()
    const save = (input: Parameters<typeof saveMapping>[2]) =>
      code(saveMapping(t.orgId, t.binding.id, input))
    expect(
      await save({ conceptId: t.mine.conceptId, fieldMap: { size: t.f.title! }, matchKey: null }),
    ).toBe("INCOMPATIBLE_FIELD")
    expect(
      await save({
        conceptId: t.mine.conceptId,
        fieldMap: { name: t.f.title! },
        matchKey: "domain",
      }),
    ).toBe("MATCH_KEY_UNMAPPED")
    expect(
      await save({
        conceptId: t.mine.conceptId,
        fieldMap: { name: t.f.title!, domain: t.f.title! },
        matchKey: null,
      }),
    ).toBe("FIELD_MAPPED_TWICE")
    expect(await save({ conceptId: t.binding.conceptId, fieldMap: {}, matchKey: null })).toBe(
      "CONCEPT_NOT_ALLOWED",
    )
    await pool.query(
      `UPDATE fields SET config = config || '{"requirement":"required"}' WHERE id = $1`,
      [t.f.notes],
    )
    expect(
      await save({ conceptId: t.mine.conceptId, fieldMap: { name: t.f.title! }, matchKey: null }),
    ).toBe("REQUIRED_FIELD_UNMAPPED")
  })

  it("back to the connector's own concept", async () => {
    const t = await setup()
    const own = t.binding.conceptId
    await t.mapToMine()
    await saveMapping(t.orgId, t.binding.id, { conceptId: null, fieldMap: {}, matchKey: null })
    const b = await bindingById(t.binding.id)
    expect(b).toMatchObject({ conceptId: own, matchKey: null })
    expect(Object.keys(b!.fieldMap).sort()).toEqual([
      "crmId",
      "domain",
      "name",
      "owner",
      "size",
      "tier",
    ])
  })
})
