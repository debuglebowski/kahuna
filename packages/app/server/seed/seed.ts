import { Effect } from "effect"
import {
  AccessRoleService,
  ConceptService,
  DashboardService,
  FieldService,
  OrgContext,
  TaskPriorityService,
  TaskStatusService,
} from "#engine"
import { conceptDashboardSeed } from "../use-cases"
import { type ConceptSpec, defaultTaskPriorities, defaultTaskStatuses, kahunaSpec } from "./spec"

/** A name's identity for matching: case, spaces, `_` and `-` don't count, so a field
 *  seeded as `works_at` is the same field as today's "Works at". */
export const nameKey = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "")

/** Get a concept by name — or a name it was seeded under before — creating it if
 *  absent (idempotent). */
const ensureConcept = (concepts: ConceptService["Service"], spec: ConceptSpec) =>
  Effect.gen(function* () {
    for (const name of [spec.name, ...(spec.formerNames ?? [])]) {
      const found = yield* concepts
        .getByName(name)
        .pipe(Effect.catchTag("ConceptNotFound", () => Effect.succeed(null)))
      if (found) return found
    }
    return yield* concepts.create({
      name: spec.name,
      pluralName: spec.pluralName,
      description: spec.description,
      icon: spec.icon,
      color: spec.color,
    })
  })

/**
 * The setup every org needs before anyone can work in it: the preset access roles,
 * Admin for the org's creator, and the default task statuses + priorities. Runs
 * once when an org is created (`auth.ts`'s `afterCreateOrganization`) and from
 * `bun run seed`. Idempotent. It creates NO concepts — a new org starts empty;
 * the starter concepts below are dev-only (`scripts/dev-dataset.ts`).
 */
export const seedKahuna = Effect.gen(function* () {
  const taskStatuses = yield* TaskStatusService
  const taskPriorities = yield* TaskPriorityService
  const accessRoles = yield* AccessRoleService

  // Access control: seed the preset roles (Admin/Member + the automation one).
  // Idempotent per role key, and the presets reproduce today's behaviour exactly
  // — see BUILTIN_ROLES.
  yield* accessRoles.ensureBuiltins

  // The founding owner gets Admin explicitly, here, once. Owner is Layer 0 now —
  // `configure` on `role`/`member` only (see `layer0Rules`) — not the blanket
  // access it used to be, so without this a brand-new org's only member would be
  // unable to create a concept, connect an integration, or do anything past
  // managing roles and people, with no UI path yet to grant themselves Admin
  // (that arrives with the member access page). This is ONLY for creation: this
  // effect has exactly one caller (`auth.ts`'s `afterCreateOrganization`, itself
  // called with `systemScope(orgId, user.id)`), so `OrgContext.actor` is always
  // the person who just created the org — never a later join or an owner
  // *promotion*, which must NOT carry this bonus grant (see `syncMembershipRole`,
  // which stays Member-only for everyone joining afterwards, owner or not).
  const { actor } = yield* OrgContext
  const admin = yield* accessRoles.getByKey("admin")
  if (admin) yield* accessRoles.assign(admin.id, actor)

  // Annotation layer: seed the org's default task statuses + priorities (idempotent).
  yield* taskStatuses.ensureDefaults(defaultTaskStatuses)
  yield* taskPriorities.ensureDefaults(defaultTaskPriorities)
})

/**
 * DEV ONLY — the starter concepts (Company, Contact, Note, Agreement Template,
 * Agreement, Policy, Runbook) with their fields, plus a list dashboard each.
 * Not part of a new org: `scripts/dev-dataset.ts` and tests that want a
 * populated model call it. Two passes: every concept first, then fields — so
 * `relation` fields can resolve their `targetName` to a concept id. Idempotent:
 * re-running skips what exists, and every create goes through the engine's
 * event-sourced append path.
 */
export const seedStarterConcepts = Effect.gen(function* () {
  const concepts = yield* ConceptService
  const fields = yield* FieldService
  const dashboards = yield* DashboardService

  const idByName = new Map<string, string>()
  for (const spec of kahunaSpec) {
    const concept = yield* ensureConcept(concepts, spec)
    idByName.set(spec.name, concept.id)
  }

  // Every concept starts with an ordinary org dashboard (its table as one list
  // widget). Idempotent by name — like the concepts above, renames after seeding
  // are the org's own business.
  const existingDashboards = yield* dashboards.list()
  const dashNames = new Set(existingDashboards.map((d) => d.name))
  for (const spec of kahunaSpec) {
    if ([spec.name, ...(spec.formerNames ?? [])].some((n) => dashNames.has(n))) continue
    yield* dashboards.create({
      name: spec.name,
      icon: spec.icon ?? null,
      scope: "org",
      body: conceptDashboardSeed(idByName.get(spec.name)!),
    })
  }

  for (const spec of kahunaSpec) {
    const conceptId = idByName.get(spec.name)!
    const existing = yield* fields.listFields(conceptId)
    const have = new Set(existing.map((f) => nameKey(f.name)))
    for (const field of spec.fields) {
      if (have.has(nameKey(field.name))) continue
      const config =
        field.kind === "relation" && field.targetName
          ? { ...(field.config ?? {}), target: idByName.get(field.targetName) }
          : field.config
      yield* fields.addField({
        conceptId,
        name: field.name,
        kind: field.kind,
        config,
        icon: field.icon,
      })
    }
  }

  // Name records by their title field, unless the org already chose one.
  for (const spec of kahunaSpec) {
    if (!spec.title) continue
    const concept = yield* concepts.getById(idByName.get(spec.name)!)
    if (concept.titleFieldId) continue
    const field = (yield* fields.listFields(concept.id)).find(
      (f) => nameKey(f.name) === nameKey(spec.title!),
    )
    if (field) yield* concepts.setTitleField(concept.id, field.id)
  }

  return { concepts: kahunaSpec.length }
})
