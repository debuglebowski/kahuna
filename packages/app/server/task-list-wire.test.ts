import { randomUUID } from "node:crypto"
import { KahunaRpcs, stripUndefined } from "@kahunalabs/contract"
import { Schema } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { auth } from "./auth"
import { cookieFor, rpcAs, signUp } from "./rpc-test-client"

/**
 * `task list` through the REAL wire (typed client → ndjson → handler → engine).
 *
 * Reported 2026-11-05 on kahuna.normain.com: `kahuna task list --assignee me`
 * returned 3 of 77 assigned tasks — only the ones on NO record. The CLI sent
 * `subjectId: undefined`; Effect 4's JSON codec encodes a present `undefined` as
 * `null`, and `subjectId: null` means "unattached only". The engine filter was
 * right (engine/test/tasks.test.ts) and the CLI test stubs the transport, so
 * neither could see it. Only a test through the codec can.
 */

type Rpc = ReturnType<typeof rpcAs>

let asOwner: Rpc
let ownerId: string
let memberId: string
let conceptA: string
let conceptB: string
let recA: string
let recB: string

beforeAll(async () => {
  const owner = await signUp()
  const member = await signUp()
  ownerId = owner.userId
  memberId = member.userId
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId: owner.userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  await auth.api.addMember({
    body: { userId: member.userId, role: "member", organizationId: org.id },
  })
  asOwner = rpcAs(await cookieFor(owner.email))

  const concept = async (name: string) =>
    (await asOwner.call((c) => c.createConcept({ name: `${name} ${randomUUID().slice(0, 6)}` }))).id
  conceptA = await concept("Vendor")
  conceptB = await concept("Asset")
  recA = (await asOwner.call((c) => c.createRecord({ conceptId: conceptA, fields: {} }))).recordId
  recB = (await asOwner.call((c) => c.createRecord({ conceptId: conceptB, fields: {} }))).recordId

  const make = (subjectId: string | null, assignee: string, title: string) =>
    asOwner.call((c) => c.createTask({ subjectId, title, assignee }))
  // Mine: 3 on A, 2 on B, 1 on no record. Plus one on A that is NOT mine.
  for (let i = 0; i < 3; i++) await make(recA, ownerId, `a${i}`)
  for (let i = 0; i < 2; i++) await make(recB, ownerId, `b${i}`)
  await make(null, ownerId, "loose")
  await make(recA, memberId, "theirs")
})

afterAll(async () => {
  await asOwner?.dispose()
})

describe("listTasks over the wire", () => {
  it("an explicit `undefined` subjectId is NOT encoded as null (the codec would)", () => {
    const payload = KahunaRpcs.requests.get("listTasks")?.payloadSchema
    if (!payload) throw new Error("listTasks not in the contract")
    const encode = Schema.encodeSync(Schema.toCodecJson(payload as Schema.Codec<unknown>))
    const raw = { subjectId: undefined, assignee: "u" }
    // The hazard itself — if Effect ever stops doing this, `stripUndefined` is moot.
    expect(encode(raw)).toMatchObject({ subjectId: null })
    expect(encode(stripUndefined(raw))).not.toHaveProperty("subjectId")
  })

  it("assignee filter counts attached tasks", async () => {
    const mine = await asOwner.call((c) =>
      // Exactly the CLI's payload shape: keys present, values undefined.
      c.listTasks({ subjectId: undefined, assignee: ownerId, statusId: undefined }),
    )
    expect(mine.map((t) => t.title).sort()).toEqual(["a0", "a1", "a2", "b0", "b1", "loose"])
  })

  it("no filter lists every task, attached or not", async () => {
    const all = await asOwner.call((c) => c.listTasks({ subjectId: undefined }))
    expect(all).toHaveLength(7)
  })

  it("status filter spans attached tasks", async () => {
    const statuses = await asOwner.call((c) => c.listTaskStatuses({}))
    const other = statuses.find((s) => !s.isDefault)
    if (!other) throw new Error("org has a single task status")
    const all = await asOwner.call((c) => c.listTasks({}))
    const target = all.find((t) => t.title === "b1")
    if (!target) throw new Error("b1 missing")
    await asOwner.call((c) =>
      c.setTaskStatus({ id: target.id, expectedVersion: target.version, statusId: other.id }),
    )
    const hit = await asOwner.call((c) =>
      c.listTasks({ subjectId: undefined, assignee: ownerId, statusId: other.id }),
    )
    expect(hit.map((t) => t.title)).toEqual(["b1"])
  })

  it("conceptId keeps only tasks on that concept's records", async () => {
    const onA = await asOwner.call((c) => c.listTasks({ conceptId: conceptA }))
    expect(onA.map((t) => t.title).sort()).toEqual(["a0", "a1", "a2", "theirs"])
    const mineOnB = await asOwner.call((c) =>
      c.listTasks({ conceptId: conceptB, assignee: ownerId }),
    )
    expect(mineOnB.map((t) => t.title).sort()).toEqual(["b0", "b1"])
  })

  it("an unknown conceptId is not-found, not an empty list", async () => {
    await expect(asOwner.call((c) => c.listTasks({ conceptId: randomUUID() }))).rejects.toThrow()
  })

  it("subjectId: null still means tasks on no record", async () => {
    const loose = await asOwner.call((c) => c.listTasks({ subjectId: null }))
    expect(loose.map((t) => t.title)).toEqual(["loose"])
  })
})

describe("updateTask over the wire", () => {
  it("an undefined field is left alone, not cleared", async () => {
    const t = await asOwner.call((c) =>
      c.createTask({ subjectId: null, title: "keep due", dueAt: "2030-01-01T00:00:00.000Z" }),
    )
    // `task update <id> --title x` sends exactly this.
    const after = await asOwner.call((c) =>
      c.updateTask({
        id: t.id,
        expectedVersion: t.version,
        title: "renamed",
        dueAt: undefined,
        description: undefined,
        priorityId: undefined,
      }),
    )
    expect(after.title).toBe("renamed")
    expect(after.dueAt).not.toBeNull()
  })
})
