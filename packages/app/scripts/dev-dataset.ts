import "../server/env" // repo-root .env before the engine reads DATABASE_URL
import { Effect } from "effect"
import { ConceptService, DashboardService, FieldService, RecordService } from "#engine"
import { runEngineOrThrow, systemScope } from "../server/runtime"
import { seedKahuna } from "../server/seed/seed"
import { kahunaSpec } from "../server/seed/spec"
import {
  addField,
  createConcept,
  createRecord,
  createRelation,
  deleteConcept,
  listRecords,
  setConceptTitleField,
  updateConcept,
} from "../server/use-cases"

/**
 * DEV ONLY: `bun scripts/dev-dataset.ts <orgId> [actorUserId]`
 *
 * Shapes an org into something you can point the integrations at:
 *   - runs the product seed on a bare org so the base concepts exist
 *   - purges `CliBulk*` concepts left by `verify-cli`
 *   - renames CompanyContact → Contact, CompanyNote → Note
 *   - gives Company / Contact a field per Zero/Apollo/Clay attribute, adds Deal
 *     (Zero deals) and Meeting (Google Calendar events)
 *   - seeds a small, linked sample graph — once (skipped if Company has records)
 *
 * Concepts are found by their immutable slug, fields by name, so re-running only
 * fills gaps. Every write goes through the use-cases (event-sourced), never SQL.
 * `actorUserId` should be an org member: records/notes get it as owner/author.
 */

const orgId = process.argv[2]
const actor = process.argv[3] ?? "system"
if (!orgId) {
  console.error("usage: bun scripts/dev-dataset.ts <orgId> [actorUserId]")
  process.exit(1)
}

interface FieldDef {
  readonly name: string
  readonly kind: "text" | "number" | "date" | "enum" | "relation" | "user"
  readonly options?: ReadonlyArray<string>
  readonly format?: string
  readonly target?: string // relation: target concept slug
  readonly icon?: string
}

interface ConceptDef {
  readonly slug: string
  readonly name: string
  readonly pluralName: string
  readonly description: string
  readonly icon: string
  readonly color: string
  readonly title: string
  readonly fields: ReadonlyArray<FieldDef>
}

/** Unformatted text on purpose: a synced value ("acme.com", "linkedin.com/in/x")
 *  must never fail a url/phone format check mid-sync. */
const MODEL: ReadonlyArray<ConceptDef> = [
  {
    slug: "company",
    name: "Company",
    pluralName: "Companies",
    description: "A customer or counterparty — the hub of the graph.",
    icon: "🏢",
    color: "#3b82f6",
    title: "name",
    fields: [
      { name: "name", kind: "text" },
      { name: "domain", kind: "text", icon: "lucide:Globe" },
      { name: "website", kind: "text", icon: "lucide:Link" },
      { name: "linkedin", kind: "text", icon: "lucide:Linkedin" },
      { name: "description", kind: "text" },
      { name: "industry", kind: "text" },
      { name: "employees", kind: "number", icon: "lucide:Users" },
      { name: "city", kind: "text" },
      { name: "country", kind: "text" },
    ],
  },
  {
    slug: "companycontact",
    name: "Contact",
    pluralName: "Contacts",
    description: "A person at a company.",
    icon: "lucide:Contact",
    color: "#10b981",
    title: "name",
    fields: [
      { name: "name", kind: "text" },
      { name: "email", kind: "text", format: "email", icon: "✉️" },
      { name: "job_title", kind: "text" },
      { name: "phone", kind: "text", icon: "lucide:Phone" },
      { name: "linkedin", kind: "text", icon: "lucide:Linkedin" },
      { name: "city", kind: "text" },
      { name: "country", kind: "text" },
      { name: "works_at", kind: "relation", target: "company", icon: "🏢" },
      { name: "reports_to", kind: "relation", target: "companycontact", icon: "lucide:Network" },
    ],
  },
  {
    slug: "deal",
    name: "Deal",
    pluralName: "Deals",
    description: "A sales opportunity with a company.",
    icon: "lucide:Handshake",
    color: "#f97316",
    title: "name",
    fields: [
      { name: "name", kind: "text" },
      { name: "stage", kind: "text" },
      { name: "stage_type", kind: "enum", options: ["lead", "in-progress", "won", "lost"] },
      { name: "value", kind: "number", icon: "lucide:DollarSign" },
      { name: "confidence", kind: "number" },
      { name: "close_date", kind: "date", icon: "📅" },
      { name: "owner", kind: "user", icon: "👤" },
      { name: "company", kind: "relation", target: "company", icon: "🏢" },
    ],
  },
  {
    slug: "companynote",
    name: "Note",
    pluralName: "Notes",
    description: "A freeform note about a company.",
    icon: "📝",
    color: "#f59e0b",
    title: "body",
    fields: [],
  },
  {
    slug: "meeting",
    name: "Meeting",
    pluralName: "Meetings",
    description: "A calendar event.",
    icon: "lucide:CalendarDays",
    color: "#8b5cf6",
    title: "title",
    fields: [
      { name: "title", kind: "text" },
      { name: "starts_at", kind: "date" },
      { name: "ends_at", kind: "date" },
      { name: "location", kind: "text", icon: "lucide:MapPin" },
      { name: "company", kind: "relation", target: "company", icon: "🏢" },
    ],
  },
]

interface ConceptRow {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly description: string | null
  readonly titleFieldId: string | null
}
interface FieldRow {
  readonly id: string
  readonly name: string
}

const program = Effect.gen(function* () {
  const log: string[] = []
  const concepts = yield* ConceptService
  // Product seed only for a bare org: it matches concepts by NAME, so after the
  // renames below a second run would resurrect CompanyContact/CompanyNote.
  const before = (yield* concepts.list({ includeArchived: true })) as ReadonlyArray<ConceptRow>
  if (!before.some((c) => c.slug === "company")) yield* seedKahuna

  const fieldsSvc = yield* FieldService
  const records = yield* RecordService
  const dashboards = yield* DashboardService

  const all = (yield* concepts.list()) as ReadonlyArray<ConceptRow>

  // 1. Junk from `verify-cli`: purge records (every version), then the concept.
  for (const c of all.filter((c) => c.slug.startsWith("clibulk"))) {
    const rows = yield* listRecords(c.id, { includeArchived: true })
    for (const r of rows) {
      const versions = yield* records.listVersions(r.recordId)
      for (const v of [...versions].reverse()) yield* records.purge({ recordVersionId: v.id })
    }
    yield* deleteConcept(c.id)
    log.push(`purged ${c.name}`)
  }

  // 2. Concepts: by slug — rename the seeded ones, create the new ones.
  const bySlug = new Map<string, ConceptRow>()
  for (const def of MODEL) {
    let c = all.find((x) => x.slug === def.slug)
    if (!c) {
      c = (yield* createConcept(def.name, def.color)) as ConceptRow
      log.push(`created ${def.name}`)
    }
    const oldName = c.name
    yield* updateConcept(c.id, {
      name: def.name,
      pluralName: def.pluralName,
      description: def.description,
      icon: def.icon,
      color: def.color,
    })
    if (oldName !== def.name) {
      log.push(`renamed ${oldName} → ${def.name}`)
      // The seed named the concept's dashboard after it; follow the rename.
      for (const d of yield* dashboards.list())
        if (d.name === oldName) yield* dashboards.update({ id: d.id, name: def.name })
    }
    bySlug.set(def.slug, { ...c, name: def.name })
  }

  // 3. Fields: add what's missing (matched by name), then the title field.
  const fieldIds = new Map<string, Map<string, string>>()
  for (const def of MODEL) {
    const c = bySlug.get(def.slug)!
    const existing = (yield* fieldsSvc.listFields(c.id)) as ReadonlyArray<FieldRow>
    const ids = new Map(existing.map((f) => [f.name, f.id]))
    for (const f of def.fields) {
      if (ids.has(f.name)) continue
      const config =
        f.kind === "relation"
          ? { target: bySlug.get(f.target!)!.id, cardinality: "one" as const }
          : f.kind === "enum"
            ? { options: f.options! }
            : f.format
              ? { format: f.format }
              : {}
      const added = (yield* addField({
        conceptId: c.id,
        name: f.name,
        kind: f.kind,
        config,
        icon: f.icon ?? null,
      })) as FieldRow
      ids.set(f.name, added.id)
      log.push(`+ ${def.name}.${f.name}`)
    }
    fieldIds.set(def.slug, ids)
    const titleId = ids.get(def.title)
    if (titleId && c.titleFieldId !== titleId) yield* setConceptTitleField(c.id, titleId)
  }

  // 4. Sample graph — once.
  const company = bySlug.get("company")!
  if ((yield* listRecords(company.id, { limit: 1 })).length > 0) {
    log.push("sample records exist — skipped")
    return log
  }
  const fid = (slug: string, name: string) => fieldIds.get(slug)!.get(name)!
  const make = (slug: string, values: Record<string, unknown>) =>
    createRecord(
      bySlug.get(slug)!.id,
      Object.fromEntries(Object.entries(values).map(([k, v]) => [fid(slug, k), v])),
    )
  const link = (slug: string, field: string, fromVersionId: string, toRecordId: string) =>
    createRelation({ fieldId: fid(slug, field), fromId: fromVersionId, toRecordId })

  const companies = [
    ["Northwind Freight", "northwind-freight.test", "Logistics", 420, "Gothenburg", "Sweden"],
    ["Bluefin Analytics", "bluefin-analytics.test", "Software", 85, "Stockholm", "Sweden"],
    ["Copperleaf Health", "copperleaf-health.test", "Healthcare", 1300, "Oslo", "Norway"],
    ["Halvard Energy", "halvard-energy.test", "Energy", 260, "Copenhagen", "Denmark"],
    ["Kestrel Robotics", "kestrel-robotics.test", "Manufacturing", 40, "Helsinki", "Finland"],
  ] as const
  const co: Record<string, string> = {}
  for (const [name, domain, industry, employees, city, country] of companies) {
    const r = yield* make("company", {
      name,
      domain,
      website: `https://${domain}`,
      industry,
      employees,
      city,
      country,
      description: `${name} — sample company for integration testing.`,
    })
    co[name] = r.recordId
  }

  const people = [
    ["Ingrid Sol", "ingrid@northwind-freight.test", "CEO", "Northwind Freight", null],
    ["Mats Ek", "mats@northwind-freight.test", "Head of Ops", "Northwind Freight", "Ingrid Sol"],
    ["Ava Lind", "ava@bluefin-analytics.test", "CTO", "Bluefin Analytics", null],
    ["Noah Berg", "noah@bluefin-analytics.test", "Engineer", "Bluefin Analytics", "Ava Lind"],
    ["Sara Dahl", "sara@copperleaf-health.test", "COO", "Copperleaf Health", null],
    ["Erik Holm", "erik@halvard-energy.test", "Procurement", "Halvard Energy", null],
    ["Lea Moss", "lea@kestrel-robotics.test", "Founder", "Kestrel Robotics", null],
  ] as const
  const person: Record<string, string> = {}
  for (const [name, email, jobTitle, at, boss] of people) {
    const r = yield* make("companycontact", { name, email, job_title: jobTitle })
    person[name] = r.recordId
    yield* link("companycontact", "works_at", r.id, co[at]!)
    if (boss) yield* link("companycontact", "reports_to", r.id, person[boss]!)
  }

  const deals = [
    [
      "Northwind — fleet rollout",
      "Negotiation",
      "in-progress",
      120000,
      60,
      "2027-02-15",
      "Northwind Freight",
    ],
    ["Bluefin — pilot", "Qualified", "lead", 15000, 20, "2027-03-01", "Bluefin Analytics"],
    ["Copperleaf — renewal", "Closed won", "won", 48000, 100, "2026-11-20", "Copperleaf Health"],
    ["Halvard — expansion", "Proposal", "in-progress", 75000, 40, "2027-01-30", "Halvard Energy"],
    ["Kestrel — starter", "Closed lost", "lost", 6000, 0, "2026-10-05", "Kestrel Robotics"],
  ] as const
  for (const [name, stage, stageType, value, confidence, close, at] of deals) {
    const r = yield* make("deal", {
      name,
      stage,
      stage_type: stageType,
      value,
      confidence,
      close_date: close,
      ...(actor !== "system" ? { owner: actor } : {}),
    })
    yield* link("deal", "company", r.id, co[at]!)
  }

  const notes = [
    ["Wants SSO before signing.", "2026-11-28", "Northwind Freight"],
    ["Pilot scope agreed: 2 teams.", "2026-12-02", "Bluefin Analytics"],
  ] as const
  for (const [body, on, at] of notes) {
    const r = yield* make("companynote", {
      body,
      noted_on: on,
      ...(actor !== "system" ? { author: actor } : {}),
    })
    yield* link("companynote", "about", r.id, co[at]!)
  }

  const meetings = [
    ["Northwind QBR", "2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z", "Video", "Northwind Freight"],
    [
      "Bluefin pilot kickoff",
      "2026-12-12T13:00:00Z",
      "2026-12-12T13:30:00Z",
      "Stockholm office",
      "Bluefin Analytics",
    ],
  ] as const
  for (const [title, starts, ends, location, at] of meetings) {
    const r = yield* make("meeting", { title, starts_at: starts, ends_at: ends, location })
    yield* link("meeting", "company", r.id, co[at]!)
  }
  log.push(
    `sample: ${companies.length} companies, ${people.length} contacts, ${deals.length} deals, ${notes.length} notes, ${meetings.length} meetings`,
  )
  return log
})

const log = await runEngineOrThrow(systemScope(orgId, actor), program)
for (const line of log) console.log(line)
console.log(`dev dataset ready in org ${orgId} (base spec: ${kahunaSpec.length} concepts)`)
process.exit(0)
