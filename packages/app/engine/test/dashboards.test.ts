import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { emptyPolicy, type PolicySet } from "../domain/access"
import type { DashboardBody, DashboardWidget } from "../domain/types"
import { ConceptService } from "../services/ConceptService"
import { DashboardService } from "../services/DashboardService"
import { SidebarViewService } from "../services/SidebarViewService"
import { newOrgId, testLayer } from "./harness"

const empty: DashboardBody = { widgets: [] }

const metric: DashboardWidget = {
  type: "metric",
  id: "w1",
  title: null,
  layout: { x: 0, y: 0, w: 3, h: 2 },
  conceptId: "c1",
  conditions: [],
  agg: "count",
}

describe("dashboards (DashboardService)", () => {
  it.effect("list seeds a single org-shared Home dashboard; idempotent", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const first = yield* dash.list()
      expect(first.length).toBe(1)
      const home = first[0]!
      expect(home.ownerId).toBeNull()
      expect(home.name).toBe("Home")
      // Starts with a greeting, the caller's tasks and the members — nothing that
      // needs a concept, since a new org has none.
      const types: string[] = []
      const walk = (n: { type?: string; children?: ReadonlyArray<unknown> }) => {
        if (n.children) for (const c of n.children) walk(c as typeof n)
        else if (n.type) types.push(n.type)
      }
      walk(home.body as Parameters<typeof walk>[0])
      expect(types).toEqual(["welcome", "tasks", "members"])
      // Calling again never double-seeds.
      const second = yield* dash.list()
      expect(second.length).toBe(1)
      expect(second[0]!.id).toBe(home.id)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("update merges the body; unknown widget types are dropped on read", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const bogus = {
        type: "bogus",
        id: "x",
        layout: { x: 0, y: 0, w: 1, h: 1 },
      } as unknown as DashboardWidget
      const body: DashboardBody = { widgets: [metric, bogus] }
      const updated = yield* dash.update({ id: home.id, body })
      // toDashboardBody filters the unrecognised widget, keeps the metric.
      expect((updated.body.widgets ?? []).map((w) => w.id)).toEqual(["w1"])

      const missing = yield* dash.update({ id: newOrgId(), body }).pipe(Effect.flip)
      expect(missing._tag).toBe("DashboardNotFound")
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("org-global widget types (tasks/members/welcome) round-trip intact", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const widgets: DashboardWidget[] = [
        {
          type: "tasks",
          id: "t1",
          title: null,
          layout: { x: 0, y: 0, w: 6, h: 5 },
          assignee: "me",
          showComposer: false,
        },
        {
          type: "members",
          id: "m1",
          title: null,
          layout: { x: 6, y: 0, w: 4, h: 5 },
          showToolbar: false,
        },
        { type: "welcome", id: "g1", title: null, layout: { x: 0, y: 5, w: 6, h: 2 } },
      ]
      const updated = yield* dash.update({ id: home.id, body: { widgets } })
      // KNOWN_WIDGETS must recognise the new types or toDashboardBody drops them.
      expect(updated.body.widgets).toEqual(widgets)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("appended widget types (goal … files) round-trip intact", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const layout = { x: 0, y: 0, w: 4, h: 3 }
      const widgets: DashboardWidget[] = [
        {
          type: "goal",
          id: "g1",
          title: null,
          layout,
          conceptId: "c1",
          conditions: [],
          agg: "count",
          target: 100,
          direction: "reach",
        },
        {
          type: "shortcuts",
          id: "s1",
          title: null,
          layout,
          items: [{ id: "i1", kind: "url", ref: "https://example.com", label: "Docs" }],
        },
        {
          type: "note",
          id: "n1",
          title: null,
          layout,
          content: { doc: { type: "doc", content: [] }, text: "hello" },
          appearance: "info",
        },
        { type: "kanban", id: "k1", title: null, layout, conditions: [], groupBy: "f1" },
        {
          type: "calendar",
          id: "cal1",
          title: null,
          layout,
          mode: "month",
          sources: [{ conceptId: "c1", dateField: "f2" }],
        },
        {
          type: "gantt",
          id: "ga1",
          title: null,
          layout,
          conditions: [],
          scale: "week",
          startField: "f3",
        },
        { type: "files", id: "fi1", title: null, layout, scope: "org" },
      ]
      const updated = yield* dash.update({ id: home.id, body: { widgets } })
      expect(updated.body.widgets).toEqual(widgets)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("auto-layout TREE body persists + reads back intact (nested groups)", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const tree: DashboardBody = {
        direction: "row",
        children: [
          {
            id: "w1",
            type: "note",
            title: null,
            w: { unit: "fr", value: 1 },
            h: { unit: "tiles", value: 10 },
            content: { doc: { type: "doc", content: [] }, text: "" },
          },
          {
            id: "g1",
            type: "group",
            direction: "col",
            w: { unit: "fr", value: 2 },
            h: { unit: "fr", value: 1 },
            children: [
              {
                id: "w2",
                type: "metric",
                title: null,
                conceptId: "c1",
                conditions: [],
                agg: "count",
                w: { unit: "pct", value: 50, min: 4, max: 20 },
                h: { unit: "fr", value: 1 },
              },
            ],
          },
          {
            id: "t1",
            type: "group",
            direction: "col",
            display: "tabs",
            label: "Views",
            active: "p2",
            tabBar: "left",
            w: { unit: "fr", value: 1 },
            h: { unit: "fr", value: 1 },
            children: [
              { id: "p1", type: "group", direction: "col", label: "One", children: [] },
              { id: "p2", type: "group", direction: "col", label: "Two", children: [] },
            ],
          },
        ],
      }
      const updated = yield* dash.update({ id: home.id, body: tree })
      // The tree document survives storage + the defensive read coercion.
      expect(updated.body.direction).toBe("row")
      expect(updated.body.children).toEqual(tree.children)
      expect(updated.body.widgets).toBeUndefined()
      // A fresh read sees the same tree (not just the write echo).
      const reread = (yield* dash.list()).find((d) => d.id === home.id)!
      expect(reread.body.children).toEqual(tree.children)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("owner scoping: a member never sees another member's personal dashboard", () =>
    Effect.gen(function* () {
      const org = newOrgId()
      const mine = yield* Effect.gen(function* () {
        const dash = yield* DashboardService
        return yield* dash.create({ name: "Mine", scope: "personal", body: { widgets: [] } })
      }).pipe(Effect.provide(testLayer(org, "alice")))

      // Bob, same org, sees the shared Home but not Alice's personal one.
      const bobList = yield* Effect.flatMap(DashboardService, (d) => d.list()).pipe(
        Effect.provide(testLayer(org, "bob")),
      )
      expect(bobList.some((d) => d.id === mine.id)).toBe(false)
      expect(bobList.every((d) => d.ownerId === null)).toBe(true)
    }),
  )

  it.effect("delete: the last shared dashboard is protected; a personal one deletes", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const protectedErr = yield* dash.remove(home.id).pipe(Effect.flip)
      expect(protectedErr._tag).toBe("DashboardProtected")

      const personal = yield* dash.create({ name: "P", scope: "personal", body: { widgets: [] } })
      const removed = yield* dash.remove(personal.id)
      expect(removed.id).toBe(personal.id)
      expect((yield* dash.list()).some((d) => d.id === personal.id)).toBe(false)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("reorder sets positions in the caller's visible list", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const a = yield* dash.create({ name: "A", scope: "org", body: { widgets: [] } })
      const reordered = yield* dash.reorder([
        { id: a.id, position: 0 },
        { id: home.id, position: 1 },
      ])
      expect(reordered.map((d) => d.id)).toEqual([a.id, home.id])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect(
    "record dashboards stay out of list(); listAll + listRecordDashboards include them",
    () =>
      Effect.gen(function* () {
        const dash = yield* DashboardService
        const cid = newOrgId() // concept_id is a uuid column
        const rec = yield* dash.create({
          name: "Card",
          scope: "org",
          body: empty,
          kind: "record",
          conceptId: cid,
        })
        expect(rec.kind).toBe("record")
        expect(rec.conceptId).toBe(cid)
        // The switcher list() is page-only.
        const page = yield* dash.list()
        expect(page.some((d) => d.id === rec.id)).toBe(false)
        expect(page.every((d) => d.kind === "page")).toBe(true)
        // listRecordDashboards is concept-scoped; listAll spans both kinds.
        expect((yield* dash.listRecordDashboards(cid)).map((d) => d.id)).toEqual([rec.id])
        const all = yield* dash.listAll()
        expect(all.some((d) => d.id === rec.id)).toBe(true)
        expect(all.some((d) => d.kind === "page")).toBe(true)
      }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("record views honour scope — a personal one is visible only to its owner", () =>
    Effect.gen(function* () {
      const org = newOrgId()
      const cid = newOrgId()
      const personal = yield* Effect.flatMap(DashboardService, (d) =>
        d.create({ name: "Mine", scope: "personal", body: empty, kind: "record", conceptId: cid }),
      ).pipe(Effect.provide(testLayer(org, "alice")))
      expect(personal.ownerId).toBe("alice")
      // Alice sees her personal record view; Bob (same org) does not.
      const aliceViews = yield* Effect.flatMap(DashboardService, (d) =>
        d.listRecordDashboards(cid),
      ).pipe(Effect.provide(testLayer(org, "alice")))
      expect(aliceViews.map((v) => v.id)).toEqual([personal.id])
      const bobViews = yield* Effect.flatMap(DashboardService, (d) =>
        d.listRecordDashboards(cid),
      ).pipe(Effect.provide(testLayer(org, "bob")))
      expect(bobViews.some((v) => v.id === personal.id)).toBe(false)
    }),
  )

  it.effect("record dashboards order by position; reorder changes which opens by default", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const cx = newOrgId() // concept_id is a uuid column
      const a = yield* dash.create({
        name: "A",
        scope: "org",
        body: empty,
        kind: "record",
        conceptId: cx,
      })
      const b = yield* dash.create({
        name: "B",
        scope: "org",
        body: empty,
        kind: "record",
        conceptId: cx,
      })
      // Created in order → A first (the one a bare reference opens).
      expect((yield* dash.listRecordDashboards(cx)).map((d) => d.id)).toEqual([a.id, b.id])
      // Reorder so B leads — reuses the shared reorder (positions are per-concept).
      yield* dash.reorder([
        { id: b.id, position: 0 },
        { id: a.id, position: 1 },
      ])
      expect((yield* dash.listRecordDashboards(cx)).map((d) => d.id)).toEqual([b.id, a.id])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("update repoints a record dashboard at a new concept; appends to its order", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const cA = newOrgId()
      const cB = newOrgId()
      // cB already has one view, so the repointed one must land after it.
      const existing = yield* dash.create({
        name: "B-first",
        scope: "org",
        body: empty,
        kind: "record",
        conceptId: cB,
      })
      const rec = yield* dash.create({
        name: "Moving",
        scope: "org",
        body: empty,
        kind: "record",
        conceptId: cA,
      })
      const moved = yield* dash.update({ id: rec.id, conceptId: cB, body: { widgets: [] } })
      expect(moved.conceptId).toBe(cB)
      // Gone from cA, appended last in cB's order.
      expect(yield* dash.listRecordDashboards(cA)).toEqual([])
      expect((yield* dash.listRecordDashboards(cB)).map((d) => d.id)).toEqual([existing.id, rec.id])
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("update ignores conceptId on a page dashboard", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const updated = yield* dash.update({ id: home.id, conceptId: newOrgId() })
      // Page dashboards have no owning concept — the repoint is a no-op.
      expect(updated.kind).toBe("page")
      expect(updated.conceptId).toBeNull()
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("purging a concept cascades to its record dashboards", () =>
    Effect.gen(function* () {
      const concepts = yield* ConceptService
      const dash = yield* DashboardService
      const c = yield* concepts.create({ name: "Vendor" })
      const rec = yield* dash.create({
        name: "Vendor view",
        scope: "org",
        body: empty,
        kind: "record",
        conceptId: c.id,
      })
      expect((yield* dash.listRecordDashboards(c.id)).map((d) => d.id)).toEqual([rec.id])
      yield* concepts.purge(c.id)
      // The concept's record dashboards are gone (no invisible orphans).
      expect(yield* dash.listRecordDashboards(c.id)).toEqual([])
      expect((yield* dash.listAll()).some((d) => d.id === rec.id)).toBe(false)
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )

  it.effect("optimistic concurrency: a stale expectedUpdatedAt conflicts", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const home = (yield* dash.list())[0]!
      const stale = new Date(home.updatedAt.getTime() - 1000)
      const conflict = yield* dash
        .update({ id: home.id, name: "X", expectedUpdatedAt: stale })
        .pipe(Effect.flip)
      expect(conflict._tag).toBe("DashboardConflict")
      // The current etag goes through; an absent etag also bypasses the check.
      const ok = yield* dash.update({
        id: home.id,
        name: "Renamed",
        expectedUpdatedAt: home.updatedAt,
      })
      expect(ok.name).toBe("Renamed")
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )
})

/**
 * ── SHARING A PERSONAL DASHBOARD ─────────────────────────────────────────────
 *
 * The claim P5 rests on: a personal dashboard is ALREADY "default deny, one implicit
 * grant to the owner", so `owner_id` needs no migration — access rules just layer on
 * top. These tests prove the layering actually works, in both directions.
 */
describe("dashboard access: rules over the owner_id default", () => {
  const OWNER = "user-owner"
  const OTHER = "user-other"

  const grant = (id: string, action: "view" | "edit" | "delete"): PolicySet => ({
    ...emptyPolicy(OTHER),
    rules: [
      {
        id: "g1",
        roleId: null,
        effect: "allow",
        actions: [action],
        resourceType: "dashboard",
        resourceId: id,
        conceptId: null,
        condition: null,
      },
    ],
  })

  /** A personal dashboard belonging to OWNER. */
  const seedPersonal = (orgId: string) =>
    Effect.runPromise(
      Effect.flatMap(DashboardService, (d) =>
        d.create({
          name: `Mine ${Math.abs(orgId.charCodeAt(0))}`,
          scope: "personal",
          body: { widgets: [] },
        }),
      ).pipe(Effect.provide(testLayer(orgId, OWNER, "member"))),
    )

  it("another member cannot see it by default, and CAN once shared", async () => {
    const orgId = newOrgId()
    const mine = await seedPersonal(orgId)

    const withoutRule = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) => d.list()).pipe(
        Effect.provide(testLayer(orgId, OTHER, "member")),
      ),
    )
    expect(withoutRule.map((d) => d.id)).not.toContain(mine.id)

    const withRule = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) => d.list()).pipe(
        Effect.provide(testLayer(orgId, OTHER, "member", grant(mine.id, "view"))),
      ),
    )
    expect(withRule.map((d) => d.id)).toContain(mine.id)
  })

  it("a `view` share does NOT confer edit — the actions are separate", async () => {
    const orgId = newOrgId()
    const mine = await seedPersonal(orgId)
    // Visible, but not writable: `findForWrite` asks for `edit`, which this rule
    // doesn't grant, so the row resolves as not-found for the write.
    const outcome = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) => d.update({ id: mine.id, name: "Hijacked" })).pipe(
        Effect.provide(testLayer(orgId, OTHER, "member", grant(mine.id, "view"))),
        Effect.map(() => "edited"),
        Effect.catchTag("DashboardNotFound", () => Effect.succeed("not-found")),
      ),
    )
    expect(outcome).toBe("not-found")
  })

  it("an `edit` share makes the write land, and the owner still owns it", async () => {
    const orgId = newOrgId()
    const mine = await seedPersonal(orgId)
    const edited = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) => d.update({ id: mine.id, name: "Collaborated" })).pipe(
        Effect.provide(testLayer(orgId, OTHER, "member", grant(mine.id, "edit"))),
      ),
    )
    expect(edited.name).toBe("Collaborated")
    // Editing another's dashboard must not silently transfer ownership to the editor.
    const stillOwners = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) => d.list()).pipe(
        Effect.provide(testLayer(orgId, OWNER, "member")),
      ),
    )
    expect(stillOwners.map((d) => d.id)).toContain(mine.id)
  })

  it("a deny closes an ORG-SHARED dashboard for one member", async () => {
    // The other direction: rules narrow as well as widen, so a shared dashboard can be
    // hidden from someone without making it personal.
    const orgId = newOrgId()
    const shared = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) =>
        d.create({ name: "Team", scope: "org", body: { widgets: [] } }),
      ).pipe(Effect.provide(testLayer(orgId, OWNER, "member"))),
    )
    const denied: PolicySet = {
      ...emptyPolicy(OTHER),
      rules: [
        {
          id: "d1",
          roleId: null,
          effect: "deny",
          actions: ["view"],
          resourceType: "dashboard",
          resourceId: shared.id,
          conceptId: null,
          condition: null,
        },
      ],
    }
    const seen = await Effect.runPromise(
      Effect.flatMap(DashboardService, (d) => d.list()).pipe(
        Effect.provide(testLayer(orgId, OTHER, "member", denied)),
      ),
    )
    expect(seen.map((d) => d.id)).not.toContain(shared.id)
  })

  it.effect("a new dashboard lands in the sidebar views it belongs to", () =>
    Effect.gen(function* () {
      const dash = yield* DashboardService
      const views = yield* SidebarViewService
      // The shared default view snapshots the dashboards that exist when it is made.
      const shared = (yield* views.list()).find((v) => v.ownerId === null)!
      const mine = yield* views.create({
        name: "Mine",
        scope: "personal",
        body: { sections: [{ id: "s", title: null, icon: null, entryIds: [] }] },
      })
      const placed = (id: string) =>
        Effect.map(views.list(), (all) => ({
          shared: all
            .find((v) => v.id === shared.id)!
            .body.sections.find((x) => x.id === "dashboards")!
            .entryIds.filter((e) => e === id).length,
          mine: all
            .find((v) => v.id === mine.id)!
            .body.sections.flatMap((x) => x.entryIds)
            .filter((e) => e === id).length,
        }))

      const org = yield* dash.create({ name: "Pipeline", scope: "org", body: empty })
      expect(yield* placed(org.id)).toEqual({ shared: 1, mine: 0 })

      const personal = yield* dash.create({ name: "Scratch", scope: "personal", body: empty })
      expect(yield* placed(personal.id)).toEqual({ shared: 0, mine: 1 })

      // Sharing it adds it to the shared view — once, however often it is saved.
      yield* dash.update({ id: personal.id, scope: "org" })
      yield* dash.update({ id: personal.id, name: "Scratchpad" })
      expect((yield* placed(personal.id)).shared).toBe(1)

      // Record views are not sidebar entries.
      const concept = yield* Effect.flatMap(ConceptService, (c) => c.create({ name: "Gadget" }))
      const record = yield* dash.create({
        name: "Gadget view",
        scope: "org",
        body: empty,
        kind: "record",
        conceptId: concept.id,
      })
      expect(yield* placed(record.id)).toEqual({ shared: 0, mine: 0 })
    }).pipe(Effect.provide(testLayer(newOrgId()))),
  )
})
