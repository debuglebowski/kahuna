import "../server/env" // repo-root .env before the engine reads DATABASE_URL
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import {
  ConceptService,
  type DashboardBody,
  DashboardService,
  defaultHomeBody,
  FieldService,
  isEmptyDashboardBody,
  RecordService,
  type SidebarSection,
  SidebarViewService,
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
 *     (Zero deals) and Meeting (empty — a Google Calendar sync target)
 *   - gives every concept without a record view a standard one (details, document,
 *     connections | notes/tasks/activity tabs, files) — managed concepts excepted,
 *     they render their own read-only view
 *   - fills the org home if it is still the old empty canvas
 *   - puts every concept dashboard in the shared sidebar, wearing its concept's icon
 *   - seeds small, linked sample records into every concept that has none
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

  // 3c. Home: orgs made before the home had a default layout got an empty one.
  const home = (yield* dashboards.list()).find((d) => d.ownerId === null)
  if (home && isEmptyDashboardBody(home.body)) {
    yield* dashboards.update({ id: home.id, body: defaultHomeBody() })
    log.push(`filled ${home.name}`)
  }

  // 3d. Every concept dashboard wears its concept's icon (`createConcept` makes the
  //     dashboard before the icon is set), and every shared dashboard is in the
  //     shared sidebar — the sidebar snapshots dashboards when it is first made,
  //     so Deal / Meeting, created later, never showed up.
  const iconByName = new Map(
    ((yield* concepts.list()) as ReadonlyArray<ConceptRow & { icon: string | null }>).map(
      (c) => [c.name, c.icon] as const,
    ),
  )
  const pages = yield* dashboards.list()
  for (const d of pages) {
    const icon = iconByName.get(d.name)
    if (d.ownerId === null && d.icon === null && icon) {
      yield* dashboards.update({ id: d.id, icon })
      log.push(`icon for ${d.name} dashboard`)
    }
  }
  const sidebars = yield* SidebarViewService
  const shared = (yield* sidebars.list()).find((v) => v.ownerId === null)
  if (shared) {
    const placed = new Set(shared.body.sections.flatMap((x) => x.entryIds))
    const missing = pages.filter((d) => d.ownerId === null && !d.hidden && !placed.has(d.id))
    if (missing.length > 0) {
      const sections = [...shared.body.sections]
      const named = sections.findIndex((x) => x.id === "dashboards")
      const target = named >= 0 ? named : sections.length - 1
      const section = sections[target] as SidebarSection
      sections[target] = {
        ...section,
        entryIds: [...section.entryIds, ...missing.map((d) => d.id)],
      }
      yield* sidebars.update({ id: shared.id, body: { sections } })
      log.push(`sidebar: + ${missing.map((d) => d.name).join(", ")}`)
    }
  }

  // 4. Sample records — per concept, only while that concept has none, so a
  //    concept the integrations filled is left alone and the rest still get data.
  //    Links point at the sample records made here, or at existing ones.
  const conceptByName = new Map(
    ((yield* concepts.list()) as ReadonlyArray<ConceptRow>).map((c) => [c.name, c] as const),
  )
  const fieldCache = new Map<string, ReadonlyArray<FieldRow>>()
  const fieldOf = (concept: string, name: string) =>
    Effect.gen(function* () {
      const c = conceptByName.get(concept)!
      if (!fieldCache.has(c.id))
        fieldCache.set(c.id, (yield* fieldsSvc.listFields(c.id)) as ReadonlyArray<FieldRow>)
      const f = fieldCache.get(c.id)!.find((x) => nameKey(x.name) === nameKey(name))
      if (!f) return yield* Effect.die(`no field ${concept}.${name}`)
      return f.id
    })
  const isEmpty = (concept: string) =>
    Effect.map(
      listRecords(conceptByName.get(concept)!.id, { limit: 1 }),
      (rows) => rows.length === 0,
    )
  const existing = (concept: string, n: number) =>
    Effect.map(listRecords(conceptByName.get(concept)!.id, { limit: n }), (rows) =>
      rows.map((r) => r.recordId),
    )
  const make = (concept: string, values: Record<string, unknown>) =>
    Effect.gen(function* () {
      const state: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(values)) {
        if (v !== null && v !== undefined) state[yield* fieldOf(concept, k)] = v
      }
      return yield* createRecord(conceptByName.get(concept)!.id, state)
    })
  const link = (concept: string, field: string, fromVersionId: string, toRecordId?: string) =>
    Effect.gen(function* () {
      if (!toRecordId) return
      yield* createRelation({
        fieldId: yield* fieldOf(concept, field),
        fromId: fromVersionId,
        toRecordId,
      })
    })
  const me = actor !== "system" ? actor : null
  const made: string[] = []
  const pick = (ids: ReadonlyArray<string>, i: number) =>
    ids.length > 0 ? ids[i % ids.length] : undefined

  const companies = [
    ["Northwind Freight", "northwind-freight.test", "Logistics", 420, "Gothenburg", "Sweden"],
    ["Bluefin Analytics", "bluefin-analytics.test", "Software", 85, "Stockholm", "Sweden"],
    ["Copperleaf Health", "copperleaf-health.test", "Healthcare", 1300, "Oslo", "Norway"],
    ["Halvard Energy", "halvard-energy.test", "Energy", 260, "Copenhagen", "Denmark"],
    ["Kestrel Robotics", "kestrel-robotics.test", "Manufacturing", 40, "Helsinki", "Finland"],
  ] as const
  let co: string[] = []
  if (yield* isEmpty("Company")) {
    for (const [name, domain, industry, employees, city, country] of companies) {
      const r = yield* make("Company", {
        name,
        domain,
        website: `https://${domain}`,
        industry,
        employees,
        city,
        country,
        description: `${name} — sample company for integration testing.`,
      })
      co.push(r.recordId)
    }
    made.push(`${companies.length} companies`)
  } else co = [...(yield* existing("Company", companies.length))]

  // [name, email, job title, company index, reports-to index]
  const people = [
    ["Ingrid Sol", "ingrid@northwind-freight.test", "CEO", 0, null],
    ["Mats Ek", "mats@northwind-freight.test", "Head of Ops", 0, 0],
    ["Ava Lind", "ava@bluefin-analytics.test", "CTO", 1, null],
    ["Noah Berg", "noah@bluefin-analytics.test", "Engineer", 1, 2],
    ["Sara Dahl", "sara@copperleaf-health.test", "COO", 2, null],
    ["Erik Holm", "erik@halvard-energy.test", "Procurement", 3, null],
    ["Lea Moss", "lea@kestrel-robotics.test", "Founder", 4, null],
  ] as const
  let person: string[] = []
  if (yield* isEmpty("Contact")) {
    for (const [name, email, jobTitle, at, boss] of people) {
      const r = yield* make("Contact", { name, email, "Job title": jobTitle })
      person.push(r.recordId)
      yield* link("Contact", "Works at", r.id, pick(co, at))
      if (boss !== null) yield* link("Contact", "Reports to", r.id, person[boss])
    }
    made.push(`${people.length} contacts`)
  } else person = [...(yield* existing("Contact", people.length))]

  if (yield* isEmpty("Deal")) {
    const deals = [
      ["Northwind — fleet rollout", "Negotiation", "in-progress", 120000, 0.6, "2027-02-15"],
      ["Bluefin — pilot", "Qualified", "lead", 15000, 0.2, "2027-03-01"],
      ["Copperleaf — renewal", "Closed won", "won", 48000, 1, "2026-11-20"],
      ["Halvard — expansion", "Proposal", "in-progress", 75000, 0.4, "2027-01-30"],
      ["Kestrel — starter", "Closed lost", "lost", 6000, 0, "2026-10-05"],
    ] as const
    for (const [i, [name, stage, stageType, value, confidence, close]] of deals.entries()) {
      const r = yield* make("Deal", {
        name,
        stage,
        "Stage type": stageType,
        value,
        confidence,
        "Close date": close,
        owner: me,
      })
      yield* link("Deal", "Company", r.id, pick(co, i))
    }
    made.push(`${deals.length} deals`)
  }

  if (yield* isEmpty("Note")) {
    const notes = [
      ["Wants SSO before signing.", "2026-11-28"],
      ["Pilot scope agreed: 2 teams.", "2026-12-02"],
    ] as const
    for (const [i, [body, on]] of notes.entries()) {
      const r = yield* make("Note", { body, "Noted on": on, author: me })
      yield* link("Note", "About", r.id, pick(co, i))
    }
    made.push(`${notes.length} notes`)
  }

  // Meeting gets NO sample rows: it is the target for Google Calendar's
  // "your own concept" sync, so anything in it should have come from Calendar.

  let templates: string[] = []
  if (yield* isEmpty("Agreement Template")) {
    const rows = [
      ["Master Services Agreement", "msa", "active", 3],
      ["Data Processing Agreement", "dpa", "active", 2],
      ["Mutual NDA", "nda", "draft", 1],
    ] as const
    for (const [name, docType, status, version] of rows) {
      const r = yield* make("Agreement Template", {
        name,
        "Doc type": docType,
        status,
        version,
        owner: me,
      })
      templates.push(r.recordId)
    }
    made.push(`${rows.length} agreement templates`)
  } else templates = [...(yield* existing("Agreement Template", 3))]

  if (yield* isEmpty("Agreement")) {
    const rows = [
      ["Northwind Freight — MSA", "active", "2026-03-01", "2028-02-28", 1, 0],
      ["Bluefin Analytics — DPA", "draft", null, null, 1, 1],
      ["Copperleaf Health — MSA", "expired", "2024-01-01", "2025-12-31", 2, 0],
    ] as const
    for (const [i, [title, status, effective, expiry, version, template]] of rows.entries()) {
      const r = yield* make("Agreement", {
        title,
        status,
        "Effective date": effective,
        "Expiry date": expiry,
        version,
        owner: me,
      })
      yield* link("Agreement", "Based on", r.id, pick(templates, template))
      yield* link("Agreement", "For", r.id, pick(co, i))
      yield* link("Agreement", "Signed by", r.id, pick(person, i * 2))
    }
    made.push(`${rows.length} agreements`)
  }

  if (yield* isEmpty("Policy")) {
    const rows = [
      ["Information security policy", "security", "published", 4, "2026-01-15", "2027-01-15"],
      ["Privacy policy", "privacy", "review", 2, null, "2027-03-01"],
      ["Travel & expense policy", "finance", "draft", 1, null, null],
    ] as const
    for (const [title, category, status, version, effective, reviewDue] of rows) {
      yield* make("Policy", {
        title,
        category,
        status,
        version,
        "Effective date": effective,
        "Review due": reviewDue,
        owner: me,
        "Approved by": status === "published" ? me : null,
      })
    }
    made.push(`${rows.length} policies`)
  }

  if (yield* isEmpty("Runbook")) {
    const rows = [
      ["Incident response", "incident", "published", "2027-02-01"],
      ["New hire onboarding", "onboarding", "review", "2027-01-10"],
      ["Production deploy", "deploy", "draft", null],
    ] as const
    for (const [title, category, status, reviewDue] of rows) {
      yield* make("Runbook", { title, category, status, "Review due": reviewDue, owner: me })
    }
    made.push(`${rows.length} runbooks`)
  }

  log.push(made.length > 0 ? `sample: ${made.join(", ")}` : "sample records exist — skipped")
  return log
})

const log = await runEngineOrThrow(systemScope(orgId, actor), program)
for (const line of log) console.log(line)
console.log(`dev dataset ready in org ${orgId} (base spec: ${kahunaSpec.length} concepts)`)
process.exit(0)
