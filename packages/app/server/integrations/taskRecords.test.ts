import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { TaskSource } from "#engine"
import { ConceptService, emptyPolicy, FieldService, type PolicySet, RecordService } from "#engine"
import { auth } from "../auth"
import { pool } from "../db"
import { createUserDirect } from "../provision"
import { runEngine, runEngineOrThrow, systemScope } from "../runtime"
import { listTaskRecords, setConceptTaskSource } from "../use-cases"
import type { ConnectionRef, Connector } from "./connector"
import { memberFor, membersByEmail } from "./members"
import { provisionConcept } from "./records"
import { PULL_JOB, registerConnector } from "./sync"
import { enabledBinding } from "./testSupport"

/**
 * Records of other concepts in the task list (`Concept.taskSource`): the setting's
 * validation, the per-user read, and how a connector fills the assignee — by
 * member email, re-synced when someone joins.
 */

const newUser = async (email = `u-${randomUUID()}@test.dev`) =>
  (await createUserDirect({ email, password: "password12345", name: "Tester" })).userId

const newOrg = async () => {
  const userId = await newUser()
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

const addMember = (orgId: string, userId: string) =>
  auth.api.addMember({ body: { userId, role: "member", organizationId: orgId } })

/** A concept shaped like a ticket: title, owner (member), status, due. */
const ticketConcept = (orgId: string, managedBy?: string) =>
  runEngineOrThrow(
    systemScope(orgId, "system"),
    Effect.gen(function* () {
      const concepts = yield* ConceptService
      const fields = yield* FieldService
      const c = yield* concepts.create({ name: `Ticket ${randomUUID().slice(0, 6)}`, managedBy })
      const title = yield* fields.addField({ conceptId: c.id, name: "Title", kind: "text" })
      const owner = yield* fields.addField({ conceptId: c.id, name: "Owner", kind: "user" })
      const status = yield* fields.addField({
        conceptId: c.id,
        name: "Status",
        kind: "enum",
        config: { options: ["open", "done", "dropped"] },
      })
      const due = yield* fields.addField({ conceptId: c.id, name: "Due", kind: "date" })
      const note = yield* fields.addField({ conceptId: c.id, name: "Note", kind: "text" })
      yield* concepts.setTitleField(c.id, title.id)
      return { id: c.id, title: title.id, owner: owner.id, status: status.id, due: due.id, note }
    }),
  )

type Ticket = Awaited<ReturnType<typeof ticketConcept>>

const sourceOf = (t: Ticket): TaskSource => ({
  enabled: true,
  assigneeFieldId: t.owner,
  statusFieldId: t.status,
  closedValues: ["done", "dropped"],
  dueFieldId: t.due,
})

const createTicket = (orgId: string, t: Ticket, values: Record<string, unknown>) =>
  runEngineOrThrow(
    systemScope(orgId, "system"),
    Effect.flatMap(RecordService, (r) => r.create({ conceptId: t.id, fields: values })),
  )

type Row = { title: string; status: string | null; dueAt: string | null; conceptId: string }

describe("task source setting", () => {
  it("validates the fields it names", async () => {
    const { orgId } = await newOrg()
    const t = await ticketConcept(orgId)
    const set = (patch: Partial<TaskSource>) =>
      runEngine(
        systemScope(orgId, "system"),
        setConceptTaskSource(t.id, { ...sourceOf(t), ...patch }),
      )

    // Assignee must be a member field, status an enum, due a date.
    expect((await set({ assigneeFieldId: t.title })).ok).toBe(false)
    expect((await set({ statusFieldId: t.due })).ok).toBe(false)
    expect((await set({ dueFieldId: t.title })).ok).toBe(false)
    // Done values must be options of the status field — and need one.
    expect((await set({ closedValues: ["shipped"] })).ok).toBe(false)
    expect((await set({ statusFieldId: null })).ok).toBe(false)
    // A field of another concept doesn't count.
    const other = await ticketConcept(orgId)
    expect((await set({ assigneeFieldId: other.owner })).ok).toBe(false)

    const ok = await set({})
    expect(ok.ok).toBe(true)
    const off = (await runEngineOrThrow(
      systemScope(orgId, "system"),
      setConceptTaskSource(t.id, { ...sourceOf(t), enabled: false }),
    )) as { taskSource: { enabled: boolean } }
    expect(off.taskSource.enabled).toBe(false)
  })

  it("is allowed on a managed (integration-owned) concept", async () => {
    const { orgId } = await newOrg()
    const t = await ticketConcept(orgId, "fake.tickets")
    const r = await runEngine(systemScope(orgId, "system"), setConceptTaskSource(t.id, sourceOf(t)))
    expect(r.ok).toBe(true)
  })
})

describe("listTaskRecords", () => {
  it("lists the caller's open records, title + status + due, and nobody else's", async () => {
    const { orgId, userId: me } = await newOrg()
    const someone = await newUser()
    await addMember(orgId, someone)
    const t = await ticketConcept(orgId)
    await runEngineOrThrow(systemScope(orgId, "system"), setConceptTaskSource(t.id, sourceOf(t)))

    await createTicket(orgId, t, {
      [t.title]: "Mine open",
      [t.owner]: me,
      [t.status]: "open",
      [t.due]: "2026-12-10",
    })
    await createTicket(orgId, t, { [t.title]: "Mine no status", [t.owner]: me })
    await createTicket(orgId, t, { [t.title]: "Mine done", [t.owner]: me, [t.status]: "done" })
    await createTicket(orgId, t, {
      [t.title]: "Mine dropped",
      [t.owner]: me,
      [t.status]: "dropped",
    })
    await createTicket(orgId, t, { [t.title]: "Theirs", [t.owner]: someone, [t.status]: "open" })
    await createTicket(orgId, t, { [t.title]: "Nobody's", [t.status]: "open" })

    const rows = (await runEngineOrThrow(systemScope(orgId, me), listTaskRecords())) as Row[]
    const byTitle = Object.fromEntries(rows.map((r) => [r.title, r]))
    expect(Object.keys(byTitle).sort()).toEqual(["Mine no status", "Mine open"])
    expect(byTitle["Mine open"]).toMatchObject({
      status: "open",
      dueAt: "2026-12-10",
      conceptId: t.id,
    })
    expect(byTitle["Mine no status"]).toMatchObject({ status: null, dueAt: null })

    // Theirs shows in their list instead.
    const theirs = (await runEngineOrThrow(systemScope(orgId, someone), listTaskRecords())) as Row[]
    expect(theirs.map((r) => r.title)).toEqual(["Theirs"])
  })

  it("shows nothing for a concept that is off, or that the caller can't read", async () => {
    const { orgId, userId: me } = await newOrg()
    const member = await newUser()
    await addMember(orgId, member)
    const t = await ticketConcept(orgId)
    await createTicket(orgId, t, { [t.title]: "Hers", [t.owner]: member, [t.status]: "open" })

    // Never configured → not in anyone's list.
    expect(await runEngineOrThrow(systemScope(orgId, member), listTaskRecords())).toEqual([])

    await runEngineOrThrow(systemScope(orgId, me), setConceptTaskSource(t.id, sourceOf(t)))
    const taskView = {
      id: "t-task",
      roleId: "test-role",
      effect: "allow" as const,
      actions: ["view"] as const,
      resourceType: "task" as const,
      resourceId: null,
      conceptId: null,
      condition: null,
    }
    const asMember = (policy: PolicySet) =>
      runEngineOrThrow({ orgId, actor: member, role: "member", policy }, listTaskRecords())

    // May see tasks, but not this concept → skipped, not an error.
    const blind: PolicySet = { ...emptyPolicy(member), rules: [taskView] }
    expect(await asMember(blind)).toEqual([])

    // Granted the concept + its records → there.
    const seeing: PolicySet = {
      ...emptyPolicy(member),
      rules: [
        taskView,
        ...(["concept", "record"] as const).map((resourceType, i) => ({
          id: `t-${i}`,
          roleId: "test-role",
          effect: "allow" as const,
          actions: ["view"] as const,
          resourceType,
          resourceId: resourceType === "concept" ? t.id : null,
          conceptId: resourceType === "record" ? t.id : null,
          condition: null,
        })),
      ],
    }
    expect(((await asMember(seeing)) as Row[]).map((r) => r.title)).toEqual(["Hers"])

    // Switched off → gone again.
    await runEngineOrThrow(
      systemScope(orgId, me),
      setConceptTaskSource(t.id, { ...sourceOf(t), enabled: false }),
    )
    expect(await asMember(seeing)).toEqual([])
  })
})

describe("connector assignees", () => {
  it("matches members by email, case-insensitively; unknown and deactivated → none", async () => {
    const { orgId } = await newOrg()
    const tag = randomUUID().slice(0, 8)
    const ann = await newUser(`ann-${tag}@test.dev`)
    const bob = await newUser(`bob-${tag}@test.dev`)
    const outsider = await newUser(`out-${tag}@test.dev`)
    await addMember(orgId, ann)
    await addMember(orgId, bob)
    await pool.query(`INSERT INTO member_deactivations (org_id, user_id) VALUES ($1, $2)`, [
      orgId,
      bob,
    ])

    const map = await membersByEmail(orgId, [
      `ANN-${tag}@Test.dev`,
      `bob-${tag}@test.dev`,
      `out-${tag}@test.dev`,
      `ghost-${tag}@test.dev`,
      null,
    ])
    expect(memberFor(map, ` ann-${tag}@test.dev `)).toBe(ann)
    expect(memberFor(map, `bob-${tag}@test.dev`)).toBeNull()
    expect(memberFor(map, `out-${tag}@test.dev`)).toBeNull()
    expect(memberFor(map, `ghost-${tag}@test.dev`)).toBeNull()
    expect(memberFor(map, null)).toBeNull()
    expect(outsider).toBeTruthy()
  })

  it("provisions a default task source once, never over an admin's choice", async () => {
    const { orgId, userId } = await newOrg()
    const spec = {
      name: `Issue ${randomUUID().slice(0, 6)}`,
      managedBy: "fake.issues",
      titleFieldKey: "title",
      taskSource: {
        assigneeKey: "who",
        statusKey: "state",
        closedValues: ["closed"],
        dueKey: "due",
      },
      fields: [
        { key: "title", name: "Title", kind: "text" as const },
        { key: "who", name: "Who", kind: "user" as const },
        {
          key: "state",
          name: "State",
          kind: "enum" as const,
          config: { options: ["open", "closed"] },
        },
        { key: "due", name: "Due", kind: "date" as const },
      ],
    }
    const scope = systemScope(orgId, userId)
    const { conceptId, fieldMap } = await provisionConcept(scope, spec)
    const get = () =>
      runEngineOrThrow(
        scope,
        Effect.flatMap(ConceptService, (c) => c.getById(conceptId)),
      )
    expect((await get()).taskSource).toEqual({
      enabled: true,
      assigneeFieldId: fieldMap.who,
      statusFieldId: fieldMap.state,
      closedValues: ["closed"],
      dueFieldId: fieldMap.due,
    })

    // An admin turns it off; the next provision leaves that alone.
    const off = { ...(await get()).taskSource!, enabled: false }
    await runEngineOrThrow(scope, setConceptTaskSource(conceptId, off))
    await provisionConcept(scope, spec)
    expect((await get()).taskSource?.enabled).toBe(false)

    // A default that doesn't fit the concept is skipped, not a failed sync.
    const bad = await provisionConcept(scope, {
      ...spec,
      name: `Issue ${randomUUID().slice(0, 6)}`,
      taskSource: { ...spec.taskSource, closedValues: ["no-such-option"] },
    })
    const badConcept = await runEngineOrThrow(
      scope,
      Effect.flatMap(ConceptService, (c) => c.getById(bad.conceptId)),
    )
    expect(badConcept.taskSource).toBeNull()
  })

  it("a new member re-queues a full pull of the org's live bindings", async () => {
    const { orgId, userId } = await newOrg()
    const id = `faketask-${randomUUID().slice(0, 8)}`
    const conn: ConnectionRef = { id: randomUUID(), orgId, userId }
    const connector: Connector<ConnectionRef> = {
      id,
      label: "Fake tickets",
      connection: async () => conn,
      activeConnections: async () => [conn],
      ref: (c) => c,
      sync: {
        objects: [
          {
            type: "ticket",
            externalIdKey: "extId",
            concept: {
              name: `Fake Ticket ${id}`,
              managedBy: id,
              fields: [
                { key: "name", name: "Name", kind: "text" },
                { key: "extId", name: "Ext ID", kind: "text", config: { unique: true } },
              ],
            },
            pull: async () => ({ records: [], nextPage: null }),
            fetchOne: async () => null,
          },
        ],
      },
    }
    registerConnector(connector)
    const binding = await enabledBinding(connector, conn, connector.sync!.objects[0]!)
    await pool.query(
      `UPDATE integration_binding SET cursor = '{"since":"2026-01-01"}'::jsonb WHERE id = $1`,
      [binding.id],
    )
    await pool.query(`DELETE FROM jobs WHERE payload->>'bindingId' = $1`, [binding.id])

    await addMember(orgId, await newUser())

    const jobs = await pool.query(
      `SELECT 1 FROM jobs WHERE kind = $1 AND status = 'pending' AND payload->>'bindingId' = $2`,
      [PULL_JOB, binding.id],
    )
    expect(jobs.rowCount).toBe(1)
    const cursor = await pool.query<{ cursor: unknown }>(
      `SELECT cursor FROM integration_binding WHERE id = $1`,
      [binding.id],
    )
    expect(cursor.rows[0]?.cursor).toEqual({})
  })
})
