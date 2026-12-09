import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ConceptService, type EngineServices, FieldService, type OrgContext } from "#engine"
import { runEngineOrThrow, systemScope } from "../runtime"
import { seedKahuna, seedStarterConcepts } from "./seed"

const run = <A, E>(orgId: string, eff: Effect.Effect<A, E, OrgContext | EngineServices>) =>
  runEngineOrThrow(systemScope(orgId, "system"), eff)

describe("kahuna seed", () => {
  it("the org setup creates no concepts — a new org starts empty", async () => {
    const org = randomUUID()
    await run(org, seedKahuna)
    await run(org, seedKahuna) // re-run must not error
    const concepts = await run(
      org,
      Effect.flatMap(ConceptService, (c) => c.list()),
    )
    expect(concepts).toEqual([])
  })

  it("the dev starter creates the 7 model concepts and is idempotent", async () => {
    const org = randomUUID()
    await run(org, seedStarterConcepts)
    await run(org, seedStarterConcepts) // re-run must not error or duplicate
    const names = await run(
      org,
      Effect.flatMap(ConceptService, (c) => c.list()).pipe(
        Effect.map((cs) => cs.map((c) => c.name).sort()),
      ),
    )
    expect(names).toEqual([
      "Agreement",
      "Agreement Template",
      "Company",
      "Contact",
      "Note",
      "Policy",
      "Runbook",
    ])
  })

  it("Agreement's relation fields resolve to concept ids + a status state machine", async () => {
    const org = randomUUID()
    await run(org, seedStarterConcepts)
    const { fields, companyId, templateId } = await run(
      org,
      Effect.gen(function* () {
        const concepts = yield* ConceptService
        const fieldSvc = yield* FieldService
        const company = yield* concepts.getByName("Company")
        const template = yield* concepts.getByName("Agreement Template")
        const agreement = yield* concepts.getByName("Agreement")
        return {
          fields: yield* fieldSvc.listFields(agreement.id),
          companyId: company.id,
          templateId: template.id,
        }
      }),
    )
    const byName = new Map(fields.map((f) => [f.name, f]))
    expect(byName.get("For")?.kind).toBe("relation")
    expect(byName.get("For")?.config.target).toBe(companyId)
    expect(byName.get("Based on")?.config.target).toBe(templateId)
    expect(byName.get("Status")?.config.transitions?.draft).toContain("active")
    expect(byName.get("Owner")?.kind).toBe("user")
  })

  it("Contact's Reports to is a self-referencing relation", async () => {
    const org = randomUUID()
    await run(org, seedStarterConcepts)
    const { reportsTo, contactId } = await run(
      org,
      Effect.gen(function* () {
        const concepts = yield* ConceptService
        const fieldSvc = yield* FieldService
        const contact = yield* concepts.getByName("Contact")
        const fs = yield* fieldSvc.listFields(contact.id)
        return { reportsTo: fs.find((f) => f.name === "Reports to"), contactId: contact.id }
      }),
    )
    expect(reportsTo?.kind).toBe("relation")
    expect(reportsTo?.config.target).toBe(contactId)
    expect(reportsTo?.config.cardinality).toBe("one")
  })

  it("CompanyNote carries a user (author) field", async () => {
    const org = randomUUID()
    await run(org, seedStarterConcepts)
    const author = await run(
      org,
      Effect.gen(function* () {
        const concepts = yield* ConceptService
        const fieldSvc = yield* FieldService
        const note = yield* concepts.getByName("Note")
        const fs = yield* fieldSvc.listFields(note.id)
        return fs.find((f) => f.name === "Author")
      }),
    )
    expect(author?.kind).toBe("user")
  })

  it("a re-seed adopts concepts + fields seeded under their former names", async () => {
    const org = randomUUID()
    // An org seeded before the rename: CompanyContact with a snake_case field.
    await run(
      org,
      Effect.gen(function* () {
        const concepts = yield* ConceptService
        const fieldSvc = yield* FieldService
        const legacy = yield* concepts.create({ name: "CompanyContact" })
        yield* fieldSvc.addField({ conceptId: legacy.id, name: "email", kind: "text" })
      }),
    )
    await run(org, seedStarterConcepts)
    const { names, contactFields } = await run(
      org,
      Effect.gen(function* () {
        const concepts = yield* ConceptService
        const fieldSvc = yield* FieldService
        const all = yield* concepts.list()
        const legacy = all.find((c) => c.name === "CompanyContact")!
        const fs = yield* fieldSvc.listFields(legacy.id)
        return { names: all.map((c) => c.name), contactFields: fs.map((f) => f.name) }
      }),
    )
    expect(names).not.toContain("Contact") // no twin next to the legacy concept
    expect(contactFields.filter((n) => n.toLowerCase() === "email")).toHaveLength(1)
    expect(contactFields).toContain("Works at") // missing fields still filled
  })
})
