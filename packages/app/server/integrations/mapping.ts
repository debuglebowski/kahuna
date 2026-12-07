import { pool } from "../db"
import type { AnySyncObject } from "./connector"
import {
  type Binding,
  bindingById,
  connectorById,
  enqueuePull,
  objectOf,
  PULL_JOB,
  provisionBinding,
  RESET_JOB,
  SyncFatal,
} from "./sync"

/**
 * Where a synced object lands: the connector's own concept (the default — every
 * property, read-only), or a member's EXISTING concept with a chosen subset of
 * properties mapped onto its fields. In a member's concept only the mapped
 * fields are synced (and locked, per linked record); everything else stays
 * theirs, and records found by the match key are linked instead of duplicated.
 */

export interface SourceField {
  readonly key: string
  readonly name: string
  readonly kind: string
  readonly options: ReadonlyArray<string> | null
  readonly writable: boolean
}

export interface TargetField {
  readonly id: string
  readonly name: string
  readonly kind: string
  /** Source keys this field may receive (kinds must agree). */
  readonly accepts: ReadonlyArray<string>
  readonly required: boolean
}

export interface TargetConcept {
  readonly id: string
  readonly name: string
  readonly fields: ReadonlyArray<TargetField>
}

export interface MappingView {
  readonly bindingId: string
  readonly connectorLabel: string
  readonly objectType: string
  /** The connector's own concept name (the default target). */
  readonly defaultConceptName: string
  /** null = the default (connector-provisioned) concept. */
  readonly conceptId: string | null
  readonly fieldMap: Record<string, string>
  readonly matchKey: string | null
  /** false until a target was saved (or the binding enabled with the default). */
  readonly configured: boolean
  /** Syncing: off until a member turns it on. */
  readonly enabled: boolean
  readonly source: ReadonlyArray<SourceField>
  readonly concepts: ReadonlyArray<TargetConcept>
}

export class MappingInvalid extends Error {
  constructor(
    readonly code: string,
    readonly detail?: unknown,
  ) {
    super(code)
  }
}

type FieldRow = {
  id: string
  concept_id: string
  name: string
  kind: string
  config: { options?: string[]; multiple?: boolean; requirement?: string } | null
}

const sourceOf = (object: AnySyncObject): ReadonlyArray<SourceField> => {
  const writable = new Set(object.push?.writable ?? [])
  return object.concept.fields.map((f) => ({
    key: f.key,
    name: f.name,
    kind: f.kind,
    options: (f.config?.options as string[] | undefined) ?? null,
    writable: writable.has(f.key),
  }))
}

/**
 * Can `target` hold `source` values without a write ever failing validation?
 * Same scalar kind (single-valued), or any text-like source into plain text;
 * an enum only into an enum offering every source option.
 */
const accepts = (target: FieldRow, source: SourceField): boolean => {
  if (target.config?.multiple) return false
  if (target.kind === "text") return source.kind === "text" || source.kind === "enum"
  if (target.kind !== source.kind) return false
  if (target.kind === "enum") {
    const offered = new Set(target.config?.options ?? [])
    return (source.options ?? []).every((o) => offered.has(o))
  }
  return target.kind === "number" || target.kind === "date" || target.kind === "user"
}

const load = async (orgId: string, bindingId: string) => {
  const binding = await bindingById(bindingId)
  if (!binding || binding.orgId !== orgId) return null
  const connector = connectorById(binding.connector)
  if (!connector) return null
  const object = objectOf(connector, binding.objectType)
  return { binding, connector, object }
}

/** Member concepts a binding may target, with the fields each source key fits. */
const targetConcepts = async (
  orgId: string,
  source: ReadonlyArray<SourceField>,
): Promise<TargetConcept[]> => {
  const concepts = await pool.query<{ id: string; name: string }>(
    `SELECT id::text, name FROM concepts
      WHERE org_id = $1 AND archived_at IS NULL AND managed_by IS NULL
        AND versioning_enabled = false AND single_record = false
      ORDER BY name`,
    [orgId],
  )
  const fields = await pool.query<FieldRow>(
    `SELECT f.id::text, f.concept_id::text, f.name, f.kind, f.config FROM fields f
       JOIN concepts c ON c.id = f.concept_id
      WHERE f.org_id = $1 AND f.archived_at IS NULL AND c.archived_at IS NULL
        AND c.managed_by IS NULL
      ORDER BY f.position, f.name`,
    [orgId],
  )
  return concepts.rows.map((c) => ({
    id: c.id,
    name: c.name,
    fields: fields.rows
      .filter((f) => f.concept_id === c.id)
      .map((f) => ({
        id: f.id,
        name: f.name,
        kind: f.kind,
        accepts: source.filter((s) => accepts(f, s)).map((s) => s.key),
        required: f.config?.requirement === "required",
      })),
  }))
}

const ownerOf = async (orgId: string, conceptId: string | null) => {
  if (!conceptId) return undefined
  const r = await pool.query<{ managed_by: string | null }>(
    `SELECT managed_by FROM concepts WHERE id::text = $1 AND org_id = $2 AND archived_at IS NULL`,
    [conceptId, orgId],
  )
  return r.rows[0] ? r.rows[0].managed_by : undefined
}

export const mappingView = async (
  orgId: string,
  bindingId: string,
): Promise<MappingView | null> => {
  const ctx = await load(orgId, bindingId)
  if (!ctx) return null
  const { binding, connector, object } = ctx
  const source = sourceOf(object)
  const owner = await ownerOf(orgId, binding.conceptId)
  const custom = owner !== undefined && owner !== connector.id
  return {
    bindingId: binding.id,
    connectorLabel: connector.label,
    objectType: binding.objectType,
    defaultConceptName: object.concept.name,
    conceptId: custom ? binding.conceptId : null,
    fieldMap: custom ? binding.fieldMap : {},
    matchKey: custom ? binding.matchKey : null,
    configured: binding.conceptId !== null,
    enabled: binding.enabled,
    source,
    concepts: await targetConcepts(orgId, source),
  }
}

export interface MappingInput {
  /** null → back to the connector's own concept. */
  readonly conceptId: string | null
  /** source key → target field id. */
  readonly fieldMap: Readonly<Record<string, string>>
  readonly matchKey: string | null
}

/**
 * Re-point a binding. Changing the target concept drops the binding's links
 * (records already synced stay where they are) and re-pulls everything, which
 * links existing records by the match key. Refused while local edits wait to be
 * pushed — they were made against the old mapping.
 */
export const saveMapping = async (
  orgId: string,
  bindingId: string,
  input: MappingInput,
): Promise<Binding> => {
  const ctx = await load(orgId, bindingId)
  if (!ctx) throw new MappingInvalid("NOT_FOUND")
  const { binding, connector, object } = ctx
  await assertIdle(binding.id)

  const conn = await connector.connection(binding.connectionId)
  if (!conn) throw new MappingInvalid("NOT_CONNECTED")
  const previousOwner = await ownerOf(orgId, binding.conceptId)
  const wasCustom = previousOwner !== undefined && previousOwner !== connector.id

  if (input.conceptId === null) {
    if (wasCustom) await dropLinks(binding.id)
    const updated = await provisionBinding(binding, connector, conn, object)
    await restartPull(updated)
    return (await bindingById(updated.id)) ?? updated
  }

  const source = sourceOf(object)
  const concept = (await targetConcepts(orgId, source)).find((c) => c.id === input.conceptId)
  if (!concept) throw new MappingInvalid("CONCEPT_NOT_ALLOWED")
  const fieldMap: Record<string, string> = {}
  const used = new Set<string>()
  for (const [key, fieldId] of Object.entries(input.fieldMap)) {
    if (!fieldId) continue
    const field = concept.fields.find((f) => f.id === fieldId)
    if (!source.some((s) => s.key === key)) throw new MappingInvalid("UNKNOWN_PROPERTY", key)
    if (!field) throw new MappingInvalid("UNKNOWN_FIELD", fieldId)
    if (!field.accepts.includes(key)) throw new MappingInvalid("INCOMPATIBLE_FIELD", key)
    if (used.has(fieldId)) throw new MappingInvalid("FIELD_MAPPED_TWICE", field.name)
    used.add(fieldId)
    fieldMap[key] = fieldId
  }
  if (Object.keys(fieldMap).length === 0) throw new MappingInvalid("NOTHING_MAPPED")
  // A required field nothing fills would fail every record the sync creates.
  const unfilled = concept.fields.filter((f) => f.required && !used.has(f.id))
  if (unfilled.length > 0)
    throw new MappingInvalid(
      "REQUIRED_FIELD_UNMAPPED",
      unfilled.map((f) => f.name),
    )
  if (input.matchKey !== null && !fieldMap[input.matchKey])
    throw new MappingInvalid("MATCH_KEY_UNMAPPED")

  if (binding.conceptId !== concept.id) await dropLinks(binding.id)
  await pool.query(
    `UPDATE integration_binding SET concept_id = $2, field_map = $3, match_key = $4,
            last_error = NULL, updated_at = now()
      WHERE id = $1`,
    [binding.id, concept.id, JSON.stringify(fieldMap), input.matchKey],
  )
  const updated = await bindingById(binding.id)
  if (!updated) throw new SyncFatal(`binding ${binding.id} vanished`)
  await restartPull(updated)
  return updated
}

/**
 * Turn a binding's sync on or off. On: a binding never mapped lands in the
 * connector's own concept, then it pulls. Off: no pulls, fetches or pushes;
 * records already synced stay, and stay read-only. Refused while edits wait to
 * be pushed (they would be stranded) or a pull is mid-run.
 */
export const setBindingEnabled = async (
  orgId: string,
  bindingId: string,
  enabled: boolean,
): Promise<Binding> => {
  const ctx = await load(orgId, bindingId)
  if (!ctx) throw new MappingInvalid("NOT_FOUND")
  let binding = ctx.binding
  if (binding.enabled === enabled) return binding
  if (enabled) {
    if (binding.conceptId === null)
      binding = await saveMapping(orgId, bindingId, {
        conceptId: null,
        fieldMap: {},
        matchKey: null,
      })
    await assertNotResetting(binding.id)
  } else await assertIdle(binding.id)
  await pool.query(
    `UPDATE integration_binding SET enabled = $2, last_error = NULL, updated_at = now()
      WHERE id = $1`,
    [binding.id, enabled],
  )
  const updated = await bindingById(binding.id)
  if (!updated) throw new SyncFatal(`binding ${binding.id} vanished`)
  if (enabled) await enqueuePull(updated)
  return updated
}

/**
 * Re-pointing or re-scoping a binding needs it quiet: local edits waiting to be
 * pushed were made against the old setup, and a pull mid-run holds the old setup
 * and would save its cursor over the fresh one.
 */
export const assertIdle = async (bindingId: string) => {
  const pending = await pool.query(
    `SELECT 1 FROM integration_pending_change p JOIN integration_link l ON l.id = p.link_id
      WHERE l.binding_id = $1 LIMIT 1`,
    [bindingId],
  )
  if ((pending.rowCount ?? 0) > 0) throw new MappingInvalid("PENDING_CHANGES")
  const running = await pool.query(
    `SELECT 1 FROM jobs WHERE kind = $1 AND status = 'running' AND payload->>'bindingId' = $2 LIMIT 1`,
    [PULL_JOB, bindingId],
  )
  if ((running.rowCount ?? 0) > 0) throw new MappingInvalid("SYNC_RUNNING")
  await assertNotResetting(bindingId)
}

/** A reset still clearing this binding's records owns it until it finishes. */
export const assertNotResetting = async (bindingId: string) => {
  const r = await pool.query(
    `SELECT 1 FROM jobs WHERE kind = $1 AND status IN ('pending', 'running')
        AND payload->>'bindingId' = $2 LIMIT 1`,
    [RESET_JOB, bindingId],
  )
  if ((r.rowCount ?? 0) > 0) throw new MappingInvalid("RESETTING")
}

/** Forget which remote object is which record (cascades pending + conflicts). */
const dropLinks = (bindingId: string) =>
  pool.query(`DELETE FROM integration_link WHERE binding_id = $1`, [bindingId])

/** Throw away the cursor (and any half-done run) and pull everything afresh. */
export const restartPull = async (binding: Binding) => {
  await pool.query(
    `UPDATE integration_binding SET cursor = '{}'::jsonb, updated_at = now() WHERE id = $1`,
    [binding.id],
  )
  await enqueuePull({ ...binding, cursor: {} })
}
