import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { auth } from "../auth"
import { pool } from "../db"
import { createUserDirect } from "../provision"
import { runEngine, systemScope } from "../runtime"
import { addField, createConcept, createRecord, linkRelation, updateRecord } from "../use-cases"
import type { ConnectionRef, Connector, ExternalRecord } from "./connector"
import { MappingInvalid, saveMapping, setBindingEnabled } from "./mapping"
import { provisionConcept } from "./records"
import { resetBinding, resetPreview, runReset } from "./reset"
import {
  browseRemote,
  includeNext,
  previewMapping,
  scopeView,
  setPicks,
  setScopeMode,
  stopSyncingRecord,
} from "./scope"
import {
  bindingById,
  enqueuePull,
  ensureBinding,
  PULL_JOB,
  registerConnector,
  runFetch,
  runPull,
} from "./sync"
import { enabledBinding } from "./testSupport"
import { recordSyncState, runPush, setBindingMode } from "./twoWay"

/**
 * Records scope: sync everything but excluded objects, or only picked ones —
 * picking from a newest-first remote list, "the next N", stopping one record,
 * and previewing how records would land.
 */

interface Remote {
  id: string
  name: string
  domain: string | null
  at: number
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

const setup = async ({ enabled = true }: { enabled?: boolean } = {}) => {
  const id = `fakescope-${randomUUID().slice(0, 8)}`
  const store = new Map<string, Remote>()
  let clock = 0
  const put = (rid: string, name: string, domain: string | null = null) =>
    store.set(rid, { id: rid, name, domain, at: ++clock })
  const toExt = (r: Remote): ExternalRecord => ({
    externalId: r.id,
    updatedAt: new Date(1_700_000_000_000 + r.at * 1000),
    values: { name: r.name, domain: r.domain },
  })
  const { orgId, userId } = await newOrg()
  const conn: ConnectionRef = { id: randomUUID(), orgId, userId }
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
              { key: "crmId", name: "CRM ID", kind: "text", config: { unique: true } },
            ],
          },
          pull: async () => ({ records: [...store.values()].map(toExt), nextPage: null }),
          browse: async (_c, { search, page, limit }) => {
            const all = [...store.values()]
              .filter((r) => !search || r.name.toLowerCase().includes(search.toLowerCase()))
              .sort((a, b) => b.at - a.at)
            const offset = page ? Number(page) : 0
            return {
              records: all.slice(offset, offset + limit).map(toExt),
              nextPage: offset + limit < all.length ? String(offset + limit) : null,
            }
          },
          fetchOne: async (_c, ext) => (store.has(ext) ? toExt(store.get(ext)!) : null),
          push: {
            writable: ["name", "domain"],
            create: async (_c, values) => {
              const rid = `new-${store.size + 1}`
              put(rid, String(values.name), (values.domain as string | null) ?? null)
              return toExt(store.get(rid)!)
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
  const binding = enabled
    ? await enabledBinding(connector, conn, object)
    : await ensureBinding(connector, conn, object)
  const scope = systemScope(orgId, userId)
  const records = async (conceptId = binding.conceptId) =>
    (
      await pool.query<{
        record_id: string
        state: Record<string, unknown>
        archived: boolean
        version_id: string
        version: number
      }>(
        `SELECT DISTINCT ON (v.record_id) v.record_id::text AS record_id, v.state,
                (rec.archived_at IS NOT NULL) AS archived, v.id AS version_id, v.version
           FROM record_versions v JOIN records rec ON rec.id = v.record_id
          WHERE v.concept_id::text = $1 AND v.archived_at IS NULL
          ORDER BY v.record_id, v.version_seq DESC`,
        [conceptId],
      )
    ).rows
  const live = async () => (await records()).filter((r) => !r.archived)
  const nameField = binding.fieldMap.name ?? ""
  const named = async (name: string) => (await records()).find((r) => r.state[nameField] === name)
  return { orgId, scope, store, put, binding, records, live, named, nameField }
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

describe("Records scope", () => {
  it("a new binding is off: nothing provisioned or pulled until enabled; off stops it", async () => {
    const t = await setup({ enabled: false })
    t.put("a", "Acme")
    t.put("b", "Beta")
    expect(t.binding).toMatchObject({ enabled: false, conceptId: null })
    expect(await enqueuePull(t.binding)).toBeNull()
    expect(await runPull(t.binding.id)).toMatchObject({ applied: 0 })
    // Records can be set up before anything comes in.
    expect(await setPicks(t.orgId, t.binding.id, [{ externalId: "b", state: "exclude" }])).toEqual({
      fetched: 0,
      released: 0,
    })

    const on = await setBindingEnabled(t.orgId, t.binding.id, true)
    expect(on.enabled).toBe(true)
    expect(on.conceptId).not.toBeNull()
    const queued = await pool.query(
      `SELECT 1 FROM jobs WHERE kind = $1 AND payload->>'bindingId' = $2 AND status = 'pending'`,
      [PULL_JOB, on.id],
    )
    expect(queued.rowCount).toBe(1)
    await runPull(on.id)
    const names = async () =>
      (await t.records(on.conceptId))
        .filter((r) => !r.archived)
        .map((r) => r.state[on.fieldMap.name!])
        .sort()
    expect(await names()).toEqual(["Acme"])

    // Off: records stay, nothing new arrives, "Sync now" has nothing to queue.
    await setBindingEnabled(t.orgId, on.id, false)
    t.put("c", "Corp")
    expect(await runPull(on.id)).toMatchObject({ applied: 0 })
    await runFetch(on.id, "c")
    expect(await enqueuePull((await bindingById(on.id))!)).toBeNull()
    expect(await names()).toEqual(["Acme"])
    await setBindingEnabled(t.orgId, on.id, true)
    await runPull(on.id)
    expect(await names()).toEqual(["Acme", "Corp"])
  })

  it("excludes one object: archived, never re-created, back when cleared", async () => {
    const t = await setup()
    t.put("a", "Acme")
    t.put("b", "Beta")
    t.put("c", "Corp")
    await runPull(t.binding.id)
    expect(await t.live()).toHaveLength(3)

    expect(await setPicks(t.orgId, t.binding.id, [{ externalId: "b", state: "exclude" }])).toEqual({
      fetched: 0,
      released: 1,
    })
    expect((await t.named("Beta"))!.archived).toBe(true)
    await runPull(t.binding.id)
    expect((await t.live()).map((r) => r.state[t.nameField]).sort()).toEqual(["Acme", "Corp"])
    expect((await scopeView(t.orgId, t.binding.id)).picks).toMatchObject([
      { externalId: "b", included: false, linked: false },
    ])

    expect(await setPicks(t.orgId, t.binding.id, [{ externalId: "b", state: "clear" }])).toEqual({
      fetched: 1,
      released: 0,
    })
    await runFetch(t.binding.id, "b")
    expect((await t.named("Beta"))!.archived).toBe(false)
  })

  it("selected: keeps what is synced, imports only picks, and the next N newest", async () => {
    const t = await setup()
    t.put("a", "Acme")
    await runPull(t.binding.id)
    for (const [id, name] of [
      ["b", "Beta"],
      ["c", "Corp"],
      ["d", "Delta"],
      ["e", "Echo"],
    ] as const)
      t.put(id, name)

    await setScopeMode(t.orgId, t.binding.id, "selected")
    expect((await bindingById(t.binding.id))!.scopeMode).toBe("selected")
    await runPull(t.binding.id)
    // Acme was already here, so it stayed picked; nothing new came in.
    expect((await t.live()).map((r) => r.state[t.nameField])).toEqual(["Acme"])

    expect(await includeNext(t.orgId, t.binding.id, 2)).toEqual({ added: 2 })
    await runPull(t.binding.id)
    expect((await t.live()).map((r) => r.state[t.nameField]).sort()).toEqual([
      "Acme",
      "Delta",
      "Echo",
    ])

    // Un-picking lets go of it.
    await setPicks(t.orgId, t.binding.id, [{ externalId: "e", state: "clear" }])
    expect((await t.named("Echo"))!.archived).toBe(true)

    // Back to all: everything but explicit exclusions.
    await setScopeMode(t.orgId, t.binding.id, "all")
    await runPull(t.binding.id)
    expect(await t.live()).toHaveLength(5)
  })

  it("newest: keeps the N most recently updated; one that drops out stays, frozen", async () => {
    const t = await setup()
    t.put("a", "Acme")
    t.put("b", "Beta")
    t.put("c", "Corp")
    expect(await code(setScopeMode(t.orgId, t.binding.id, "newest", 0))).toBe("BAD_LIMIT")
    expect(await code(setScopeMode(t.orgId, t.binding.id, "newest", 1001))).toBe("BAD_LIMIT")
    await setScopeMode(t.orgId, t.binding.id, "newest", 2)
    expect(await scopeView(t.orgId, t.binding.id)).toMatchObject({ mode: "newest", limit: 2 })
    const names = async () => (await t.live()).map((r) => r.state[t.nameField]).sort()

    await runPull(t.binding.id)
    expect(await names()).toEqual(["Beta", "Corp"])

    // Acme is updated upstream: it rolls in, Beta drops out — and stays, frozen.
    t.put("a", "Acme 2")
    t.store.set("b", { ...t.store.get("b")!, name: "Beta changed" }) // no newer: still out
    await runPull(t.binding.id)
    expect(await names()).toEqual(["Acme 2", "Beta", "Corp"])

    // A full pull's deletion sweep doesn't mistake the frozen one for deleted.
    await pool.query(
      `UPDATE integration_binding SET cursor = '{}'::jsonb, last_full_sync_at = NULL WHERE id = $1`,
      [t.binding.id],
    )
    await runPull(t.binding.id)
    expect(await names()).toEqual(["Acme 2", "Beta", "Corp"])
    // Nor does fetching it one-off: still frozen.
    await runFetch(t.binding.id, "b")
    expect(await names()).toEqual(["Acme 2", "Beta", "Corp"])

    // Deleted upstream (on a full pull) is still archived — and Beta, back in the
    // top 2, catches up.
    t.store.delete("c")
    await pool.query(
      `UPDATE integration_binding SET cursor = '{}'::jsonb, last_full_sync_at = NULL WHERE id = $1`,
      [t.binding.id],
    )
    await runPull(t.binding.id)
    expect(await names()).toEqual(["Acme 2", "Beta changed"])

    // Excluding lets go, even a frozen one; an excluded one never counts toward N.
    expect(await setPicks(t.orgId, t.binding.id, [{ externalId: "b", state: "exclude" }])).toEqual({
      fetched: 0,
      released: 1,
    })
    expect(await names()).toEqual(["Acme 2"])
    t.put("d", "Delta")
    await setPicks(t.orgId, t.binding.id, [{ externalId: "a", state: "exclude" }])
    await runPull(t.binding.id)
    expect((await bindingById(t.binding.id))!.scopeIds).toEqual(["d"])
    expect(await names()).toEqual(["Delta"])
  })

  it("lists remote objects newest first with their status, and searches", async () => {
    const t = await setup()
    t.put("a", "Acme", "acme.com")
    t.put("b", "Beta")
    t.put("c", "Corp")
    await setScopeMode(t.orgId, t.binding.id, "selected")
    await setPicks(t.orgId, t.binding.id, [{ externalId: "a", label: "Acme", state: "include" }])
    await runFetch(t.binding.id, "a")
    await setPicks(t.orgId, t.binding.id, [{ externalId: "b", state: "exclude" }])

    const page = await browseRemote(t.orgId, t.binding.id, { search: null, page: null })
    expect(page.items.map((i) => [i.externalId, i.linked, i.pick])).toEqual([
      ["c", false, null],
      ["b", false, false],
      ["a", true, true],
    ])
    expect(page.items[2]).toMatchObject({ label: "Acme", detail: "acme.com" })
    const found = await browseRemote(t.orgId, t.binding.id, { search: "cor", page: null })
    expect(found.items.map((i) => i.label)).toEqual(["Corp"])
  })

  it("stops syncing one record from the record itself", async () => {
    const t = await setup()
    t.put("a", "Acme")
    await runPull(t.binding.id)
    const rec = (await t.named("Acme"))!
    expect((await recordSyncState(t.orgId, rec.record_id)).syncedFrom).toMatchObject([
      { connectorLabel: "Fake CRM", objectType: "company" },
    ])
    expect(await stopSyncingRecord(t.orgId, rec.record_id)).toBe(1)
    expect((await t.named("Acme"))!.archived).toBe(true)
    expect((await recordSyncState(t.orgId, rec.record_id)).syncedFrom).toEqual([])
    await runPull(t.binding.id)
    expect((await t.named("Acme"))!.archived).toBe(true)
    expect(await code(stopSyncingRecord(t.orgId, rec.record_id))).toBe("NOT_SYNCED")
  })

  it("refuses to let go of a record with unpushed edits; a local create in selected is picked", async () => {
    const t = await setup()
    t.put("a", "Acme")
    await runPull(t.binding.id)
    await setBindingMode(t.orgId, t.binding.id, "two_way")
    const rec = (await t.named("Acme"))!
    const edited = await runEngine(
      t.scope,
      updateRecord(rec.version_id, Number(rec.version), { [t.nameField]: "Acme 2" }),
    )
    expect(edited.ok).toBe(true)
    expect(
      await code(setPicks(t.orgId, t.binding.id, [{ externalId: "a", state: "exclude" }])),
    ).toBe("PENDING_CHANGES")
    expect(await code(setScopeMode(t.orgId, t.binding.id, "selected"))).toBe("PENDING_CHANGES")
    await runPush(t.binding.id, (await linkOf(t.binding.id, "a"))!)

    await setScopeMode(t.orgId, t.binding.id, "selected")
    const made = await runEngine(
      t.scope,
      createRecord(t.binding.conceptId!, { [t.nameField]: "Made here" }),
    )
    expect(made.ok).toBe(true)
    const link = (
      await pool.query<{ id: string }>(
        `SELECT id FROM integration_link WHERE binding_id = $1 AND external_id IS NULL`,
        [t.binding.id],
      )
    ).rows[0]!.id
    await runPush(t.binding.id, link)
    await runPull(t.binding.id)
    expect((await t.named("Made here"))!.archived).toBe(false)
    expect(
      (await scopeView(t.orgId, t.binding.id)).picks.some((p) => p.label === "Made here"),
    ).toBe(true)
  })

  it("previews a mapping without writing, incl. records the match key would link", async () => {
    const t = await setup()
    t.put("a", "Acme", "acme.com")
    t.put("b", "Beta", "beta.io")
    const mine = await provisionConcept(t.scope, {
      name: `Mine ${randomUUID().slice(0, 6)}`,
      titleFieldKey: "title",
      fields: [
        { key: "title", name: "Title", kind: "text" },
        { key: "site", name: "Website", kind: "text" },
      ],
    })
    const ours = await runEngine(
      t.scope,
      createRecord(mine.conceptId, {
        [mine.fieldMap.title!]: "Our Acme",
        [mine.fieldMap.site!]: "ACME.COM",
      }),
    )
    expect(ours.ok).toBe(true)

    const own = await previewMapping(t.orgId, t.binding.id, {
      conceptId: null,
      fieldMap: {},
      matchKey: null,
    })
    expect(own.map((r) => r.label)).toEqual(["Beta", "Acme"])
    expect(own[0]!.values).toContainEqual({ field: "Domain", value: "beta.io" })

    const input = {
      conceptId: mine.conceptId,
      fieldMap: { name: mine.fieldMap.title!, domain: mine.fieldMap.site! },
      matchKey: "domain",
    }
    const rows = await previewMapping(t.orgId, t.binding.id, input)
    expect(rows.find((r) => r.label === "Acme")).toMatchObject({
      matches: "Our Acme",
      values: [
        { field: "Title", value: "Acme" },
        { field: "Website", value: "acme.com" },
      ],
    })
    expect(rows.find((r) => r.label === "Beta")!.matches).toBeNull()
    expect(await t.records()).toHaveLength(0)

    // Saved and pulled: Acme is now linked, in the preview too.
    await saveMapping(t.orgId, t.binding.id, input)
    await runPull(t.binding.id)
    const after = await previewMapping(t.orgId, t.binding.id, input)
    expect(after.find((r) => r.label === "Acme")).toMatchObject({ linked: true, matches: null })
  })
})

describe("Reset", () => {
  const linkCount = async (bindingId: string) =>
    Number(
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM integration_link WHERE binding_id = $1`,
          [bindingId],
        )
      ).rows[0]?.n,
    )
  const recordCount = async (conceptId: string) =>
    Number(
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM records WHERE concept_id::text = $1`,
          [conceptId],
        )
      ).rows[0]?.n,
    )

  it("switches off, purges what it imported (archived too), and re-imports cleanly", async () => {
    const t = await setup()
    t.put("a", "Acme")
    t.put("b", "Beta")
    await runPull(t.binding.id)
    await setPicks(t.orgId, t.binding.id, [{ externalId: "b", state: "exclude" }]) // archives Beta
    expect(await resetPreview(t.orgId, t.binding.id)).toEqual({ purge: 2, keep: 0 })

    await resetBinding(t.orgId, t.binding.id, t.scope.actor)
    const off = (await bindingById(t.binding.id))!
    expect(off).toMatchObject({ enabled: false, lastSyncAt: null })
    expect(off.cursor).toEqual({})
    // Until the purge finishes the binding is the reset's.
    expect(await code(setBindingEnabled(t.orgId, t.binding.id, true))).toBe("RESETTING")
    expect(await code(setScopeMode(t.orgId, t.binding.id, "selected"))).toBe("RESETTING")

    expect(await runReset(t.binding.id, t.scope.actor)).toMatchObject({ done: true, purged: 2 })
    expect(await recordCount(t.binding.conceptId!)).toBe(0)
    expect(await linkCount(t.binding.id)).toBe(0)

    // Config survives; enabling again imports afresh — no unique-key clash.
    await pool.query(`UPDATE jobs SET status = 'done' WHERE payload->>'bindingId' = $1`, [
      t.binding.id,
    ])
    await setBindingEnabled(t.orgId, t.binding.id, true)
    await runPull(t.binding.id)
    expect((await t.live()).map((r) => r.state[t.nameField])).toEqual(["Acme"])
  })

  it("in a member's concept: purges what it created, keeps what it adopted", async () => {
    const t = await setup()
    t.put("a", "Acme", "acme.com")
    t.put("b", "Beta", "beta.io")
    const mine = await provisionConcept(t.scope, {
      name: `Mine ${randomUUID().slice(0, 6)}`,
      titleFieldKey: "title",
      fields: [
        { key: "title", name: "Title", kind: "text" },
        { key: "site", name: "Website", kind: "text" },
      ],
    })
    await runEngine(
      t.scope,
      createRecord(mine.conceptId, {
        [mine.fieldMap.title!]: "Our Acme",
        [mine.fieldMap.site!]: "acme.com",
      }),
    )
    await saveMapping(t.orgId, t.binding.id, {
      conceptId: mine.conceptId,
      fieldMap: { domain: mine.fieldMap.site! },
      matchKey: "domain",
    })
    await runPull(t.binding.id)
    expect(await recordCount(mine.conceptId)).toBe(2)
    expect(await resetPreview(t.orgId, t.binding.id)).toEqual({ purge: 1, keep: 1 })

    await resetBinding(t.orgId, t.binding.id, t.scope.actor)
    expect(await runReset(t.binding.id, t.scope.actor)).toMatchObject({ purged: 1, kept: 1 })
    const left = await t.records(mine.conceptId)
    expect(left.map((r) => r.state[mine.fieldMap.title!])).toEqual(["Our Acme"])
    expect(await linkCount(t.binding.id)).toBe(0)
  })

  it("keeps a record another record still references, and says so", async () => {
    const t = await setup()
    t.put("a", "Acme")
    t.put("b", "Beta")
    await runPull(t.binding.id)
    const acme = (await t.named("Acme"))!
    const deals = await runEngine(t.scope, createConcept(`Deal ${randomUUID().slice(0, 6)}`))
    if (!deals.ok) throw new Error("createConcept failed")
    const dealsId = (deals.data as { id: string }).id
    const rel = await runEngine(
      t.scope,
      addField({
        conceptId: dealsId,
        name: "Company",
        kind: "relation",
        config: { target: t.binding.conceptId! },
      }),
    )
    const deal = await runEngine(t.scope, createRecord(dealsId, {}))
    if (!rel.ok || !deal.ok) throw new Error("setup failed")
    const linked = await runEngine(
      t.scope,
      linkRelation(
        (rel.data as { id: string }).id,
        (deal.data as { id: string }).id,
        acme.version_id,
      ),
    )
    expect(linked.ok).toBe(true)

    await resetBinding(t.orgId, t.binding.id, t.scope.actor)
    expect(await runReset(t.binding.id, t.scope.actor)).toMatchObject({ purged: 1, kept: 1 })
    expect((await t.records()).map((r) => r.state[t.nameField])).toEqual(["Acme"])
    expect((await bindingById(t.binding.id))!.lastError).toMatch(/kept 1 record/)
  })

  it("refuses while local edits wait to be pushed", async () => {
    const t = await setup()
    t.put("a", "Acme")
    await runPull(t.binding.id)
    await setBindingMode(t.orgId, t.binding.id, "two_way")
    const acme = (await t.named("Acme"))!
    await runEngine(
      t.scope,
      updateRecord(acme.version_id, Number(acme.version), { [t.nameField]: "Acme 2" }),
    )
    expect(await code(resetBinding(t.orgId, t.binding.id, t.scope.actor))).toBe("PENDING_CHANGES")
    expect((await bindingById(t.binding.id))!.enabled).toBe(true)
  })
})

const linkOf = async (bindingId: string, externalId: string) =>
  (
    await pool.query<{ id: string }>(
      `SELECT id FROM integration_link WHERE binding_id = $1 AND external_id = $2`,
      [bindingId, externalId],
    )
  ).rows[0]?.id
