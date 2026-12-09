import "../server/env" // repo-root .env before the engine reads DATABASE_URL
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import {
  ConceptService,
  type DashboardBody,
  DashboardService,
  FieldService,
  RecordService,
} from "#engine"
import { runEngineOrThrow, systemScope } from "../server/runtime"
import { nameKey, seedKahuna, seedStarterConcepts } from "../server/seed/seed"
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
  updateField,
} from "../server/use-cases"

/**
 * DEV ONLY: `bun scripts/dev-dataset.ts <orgId> [actorUserId]`
 *
 * Shapes an org into something you can point the integrations at:
 *   - runs the org setup + the starter concepts (Company, Contact, Note, Agreement
 *     Template, Agreement, Policy, Runbook) — a new org has none of them
 *   - purges `CliBulk*` concepts left by `verify-cli`
 *   - brings names up to date: concepts seeded under a former name
 *     (CompanyContact → Contact, …) and snake_case fields (`works_at` → "Works at")
 *   - gives Company / Contact a field per Zero/Apollo/Clay attribute, adds Deal
 *     (Zero deals) and Meeting (Google Calendar events)
 *   - gives every concept without a record view a standard one (details, document,
 *     connections | notes/tasks/activity tabs, files) — managed concepts excepted,
 *     they render their own read-only view
 *   - seeds a small, linked sample graph — once (skipped if Company has records)
 *
 * Concepts are found by their immutable slug, fields by `nameKey` (case, spaces
 * and `_` ignored), so re-running only fills gaps. Every write goes through the use-cases (event-sourced), never SQL.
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
    title: "Name",
    fields: [
      { name: "Name", kind: "text" },
      { name: "Domain", kind: "text", icon: "lucide:Globe" },
      { name: "Website", kind: "text", icon: "lucide:Link" },
      { name: "LinkedIn", kind: "text", icon: "lucide:Briefcase" },
      { name: "Description", kind: "text" },
      { name: "Industry", kind: "text" },
      { name: "Employees", kind: "number", icon: "lucide:Users" },
      { name: "City", kind: "text" },
      { name: "Country", kind: "text" },
    ],
  },
  {
    slug: "companycontact",
    name: "Contact",
    pluralName: "Contacts",
    description: "A person at a company.",
    icon: "lucide:Contact",
    color: "#10b981",
    title: "Name",
    fields: [
      { name: "Name", kind: "text" },
      { name: "Email", kind: "text", format: "email", icon: "✉️" },
      { name: "Job title", kind: "text" },
      { name: "Phone", kind: "text", icon: "lucide:Phone" },
      { name: "LinkedIn", kind: "text", icon: "lucide:Briefcase" },
      { name: "City", kind: "text" },
      { name: "Country", kind: "text" },
      { name: "Works at", kind: "relation", target: "company", icon: "🏢" },
      { name: "Reports to", kind: "relation", target: "companycontact", icon: "lucide:Network" },
    ],
  },
  {
    slug: "deal",
    name: "Deal",
    pluralName: "Deals",
    description: "A sales opportunity with a company.",
    icon: "lucide:Handshake",
    color: "#f97316",
    title: "Name",
    fields: [
      { name: "Name", kind: "text" },
      { name: "Stage", kind: "text" },
      { name: "Stage type", kind: "enum", options: ["lead", "in-progress", "won", "lost"] },
      { name: "Value", kind: "number", icon: "lucide:DollarSign" },
      { name: "Confidence", kind: "number" },
      { name: "Close date", kind: "date", icon: "📅" },
      { name: "Owner", kind: "user", icon: "👤" },
      { name: "Company", kind: "relation", target: "company", icon: "🏢" },
    ],
  },
  {
    slug: "companynote",
    name: "Note",
    pluralName: "Notes",
    description: "A freeform note about a company.",
    icon: "📝",
    color: "#f59e0b",
    title: "Body",
    fields: [],
  },
  {
    slug: "meeting",
    name: "Meeting",
    pluralName: "Meetings",
    description: "A calendar event.",
    icon: "lucide:CalendarDays",
    color: "#8b5cf6",
    title: "Title",
    fields: [
      { name: "Title", kind: "text" },
      { name: "Starts at", kind: "date" },
      { name: "Ends at", kind: "date" },
      { name: "Location", kind: "text", icon: "lucide:MapPin" },
      { name: "Company", kind: "relation", target: "company", icon: "🏢" },
    ],
  },
]

interface ConceptRow {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly description: string | null
  readonly titleFieldId: string | null
  readonly managedBy: string | null
  readonly versioningEnabled: boolean
}
interface FieldRow {
  readonly id: string
  readonly name: string
  readonly kind?: string
}

const fr = (value: number) => ({ unit: "fr" as const, value, min: 6 })
const widget = (type: string, extra: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  type,
  title: null,
  w: fr(1),
  h: fr(1),
  ...extra,
})

/**
 * A plain record view: the record itself on the left (details, its rich text,
 * what it's connected to), the conversation around it on the right (notes, tasks,
 * activity — and versions when it has them — as tabs, files below).
 */
const recordViewBody = (concept: ConceptRow, fields: ReadonlyArray<FieldRow>): DashboardBody => {
  const richtext = fields.find((f) => f.kind === "richtext")
  const main = [
    widget("record-details"),
    ...(richtext
      ? [
          widget("document", {
            conceptId: concept.id,
            recordVersionId: null,
            fieldId: richtext.id,
          }),
        ]
      : []),
    widget("record-connections"),
  ]
  const tabs = [
    widget("record-notes", { title: "Notes" }),
    widget("record-tasks", { title: "Tasks" }),
    widget("record-activity", { title: "Activity" }),
    ...(concept.versioningEnabled ? [widget("record-versions", { title: "Versions" })] : []),
  ]
  return {
    direction: "row",
    children: [
      { id: randomUUID(), type: "group", direction: "col", w: fr(2), children: main },
      {
        id: randomUUID(),
        type: "group",
        direction: "col",
        w: fr(1),
        children: [
          {
            id: randomUUID(),
            type: "group",
            direction: "col",
            display: "tabs",
            tabBar: "top",
            h: fr(2),
            children: tabs,
          },
          widget("files", {
            conceptId: null,
            scope: "recordVersion",
            recordVersionId: null,
            allowUpload: true,
          }),
        ],
      },
    ],
  } as unknown as DashboardBody
}

const program = Effect.gen(function* () {
  const log: string[] = []
  const concepts = yield* ConceptService
  yield* seedKahuna
  yield* seedStarterConcepts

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
    // The seed named the concept's dashboard after it; follow the rename.
    if (oldName !== def.name) {
      log.push(`renamed ${oldName} → ${def.name}`)
      for (const d of yield* dashboards.list())
        if (d.name === oldName) yield* dashboards.update({ id: d.id, name: def.name })
    }
    bySlug.set(def.slug, { ...c, name: def.name })
  }
  const followRename = (from: string, to: string) =>
    Effect.gen(function* () {
      log.push(`renamed ${from} → ${to}`)
      for (const d of yield* dashboards.list())
        if (d.name === from) yield* dashboards.update({ id: d.id, name: to })
    })
  // Product-seed concepts still under a former name (the seed finds them by it).
  const labelsOf = new Map<string, ReadonlyArray<string>>() // concept id → field labels
  for (const spec of kahunaSpec) {
    const c = all.find((x) => [spec.name, ...(spec.formerNames ?? [])].includes(x.name))
    if (!c) continue
    labelsOf.set(
      c.id,
      spec.fields.map((f) => f.name),
    )
    if (c.name === spec.name || [...bySlug.values()].some((b) => b.id === c.id)) continue
    yield* updateConcept(c.id, { name: spec.name, description: c.description })
    yield* followRename(c.name, spec.name)
  }
  for (const def of MODEL) {
    const id = bySlug.get(def.slug)!.id
    labelsOf.set(id, [...(labelsOf.get(id) ?? []), ...def.fields.map((f) => f.name)])
  }

  // 2b. Field labels: same field under an older spelling (`works_at`) → today's label.
  for (const [conceptId, labels] of labelsOf) {
    const byKey = new Map(labels.map((l) => [nameKey(l), l]))
    const live = (yield* fieldsSvc.listFields(conceptId)) as ReadonlyArray<FieldRow>
    for (const f of live) {
      const label = byKey.get(nameKey(f.name))
      if (!label || label === f.name) continue
      // A twin already carries the label (made by hand): leave both, say so.
      if (live.some((o) => o.name === label)) {
        log.push(`field ${f.name}: "${label}" already exists — left as is`)
        continue
      }
      yield* updateField({ id: f.id, name: label })
      log.push(`field ${f.name} → ${label}`)
    }
  }

  // 3. Fields: add what's missing (matched by name), then the title field.
  const fieldIds = new Map<string, Map<string, string>>()
  for (const def of MODEL) {
    const c = bySlug.get(def.slug)!
    const existing = (yield* fieldsSvc.listFields(c.id)) as ReadonlyArray<FieldRow>
    const ids = new Map(existing.map((f) => [nameKey(f.name), f.id]))
    for (const f of def.fields) {
      if (ids.has(nameKey(f.name))) continue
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
      ids.set(nameKey(f.name), added.id)
      log.push(`+ ${def.name}.${f.name}`)
    }
    fieldIds.set(def.slug, ids)
    const titleId = ids.get(nameKey(def.title))
    if (titleId && c.titleFieldId !== titleId) yield* setConceptTitleField(c.id, titleId)
  }

  // 3b. Record views: every concept that has none gets the plain one above.
  for (const c of (yield* concepts.list()) as ReadonlyArray<ConceptRow>) {
    if (c.managedBy) continue
    if ((yield* dashboards.listRecordDashboards(c.id)).length > 0) continue
    const fields = (yield* fieldsSvc.listFields(c.id)) as ReadonlyArray<FieldRow>
    yield* dashboards.create({
      name: c.name,
      scope: "org",
      kind: "record",
      conceptId: c.id,
      body: recordViewBody(c, fields),
    })
    log.push(`record view for ${c.name}`)
  }

  // 4. Sample graph — once.
  const company = bySlug.get("company")!
  if ((yield* listRecords(company.id, { limit: 1 })).length > 0) {
    log.push("sample records exist — skipped")
    return log
  }
  const fid = (slug: string, name: string) => fieldIds.get(slug)!.get(nameKey(name))!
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
