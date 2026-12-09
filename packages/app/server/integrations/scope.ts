import { pool } from "../db"
import type { AnySyncObject, ExternalRecord } from "./connector"
import { assertIdle, type MappingInput, MappingInvalid, restartPull } from "./mapping"
import {
  applyRemoteDeletion,
  type Binding,
  bindingById,
  connectorById,
  enqueueFetch,
  inScope,
  isMemberConcept,
  MAX_NEWEST,
  objectOf,
  type ScopeMode,
} from "./sync"

/**
 * Which remote objects a binding syncs — its Records scope:
 *
 *   all       every remote object, minus the ones a member excluded (the default)
 *   selected  only the ones a member picked (a demo, a trial, "25 at a time")
 *   newest    the N most recently updated, minus excluded ones; it rolls forward
 *             each pull, and one that falls out stays as it is (frozen, not let go)
 *
 * Picks live in `integration_pick`. An object leaving the scope is let go like a
 * remote deletion (archived in the connector's own concept, unlinked in a
 * member's); one entering it is fetched at once. Also: the remote list to pick
 * from, a preview of how records would land, and "stop syncing" for one record.
 */

const MAX_PICKS_PER_CALL = 500
const BROWSE_PAGE = 25
const PREVIEW_SIZE = 5

const load = async (orgId: string, bindingId: string) => {
  const binding = await bindingById(bindingId)
  if (!binding || binding.orgId !== orgId) throw new MappingInvalid("NOT_FOUND")
  const connector = connectorById(binding.connector)
  if (!connector) throw new MappingInvalid("NOT_FOUND")
  const object = objectOf(connector, binding.objectType)
  return { binding, connector, object }
}

const connected = async (orgId: string, bindingId: string) => {
  const ctx = await load(orgId, bindingId)
  const conn = await ctx.connector.connection(ctx.binding.connectionId)
  if (!conn) throw new MappingInvalid("NOT_CONNECTED")
  return { ...ctx, conn }
}

/** What names a remote object in a list: its title field, else its id. */
export const labelOf = (object: AnySyncObject, ext: ExternalRecord): string => {
  const v = ext.values[object.concept.titleFieldKey ?? "name"]
  return typeof v === "string" && v.trim() !== "" ? v : ext.externalId
}

/** A second line for the list: the first other text value (a domain, an email). */
const detailOf = (object: AnySyncObject, ext: ExternalRecord): string | null => {
  for (const f of object.concept.fields) {
    if (f.kind !== "text" || f.key === object.concept.titleFieldKey) continue
    if (f.key === object.externalIdKey) continue
    const v = ext.values[f.key]
    if (typeof v === "string" && v.trim() !== "") return v
  }
  return null
}

/** Record titles by lineage id (newest live version, the concept's title field). */
const recordTitles = async (orgId: string, recordIds: ReadonlyArray<string>) => {
  if (recordIds.length === 0) return new Map<string, string>()
  const r = await pool.query<{ record_id: string; title: string | null }>(
    `SELECT DISTINCT ON (v.record_id) v.record_id::text AS record_id,
            v.state->>(c.title_field_id::text) AS title
       FROM record_versions v JOIN concepts c ON c.id = v.concept_id
      WHERE v.org_id = $1 AND v.record_id::text = ANY($2::text[]) AND v.archived_at IS NULL
      ORDER BY v.record_id, v.version_seq DESC`,
    [orgId, recordIds],
  )
  return new Map(
    r.rows.filter((row) => row.title).map((row) => [row.record_id, row.title as string]),
  )
}

const liveLinks = async (bindingId: string, externalIds: ReadonlyArray<string>) => {
  if (externalIds.length === 0) return new Set<string>()
  const r = await pool.query<{ external_id: string }>(
    `SELECT external_id FROM integration_link
      WHERE binding_id = $1 AND remote_deleted_at IS NULL AND external_id = ANY($2::text[])`,
    [bindingId, externalIds],
  )
  return new Set(r.rows.map((row) => row.external_id))
}

const picksOf = async (bindingId: string, externalIds: ReadonlyArray<string>) => {
  if (externalIds.length === 0) return new Map<string, boolean>()
  const r = await pool.query<{ external_id: string; included: boolean }>(
    `SELECT external_id, included FROM integration_pick
      WHERE binding_id = $1 AND external_id = ANY($2::text[])`,
    [bindingId, externalIds],
  )
  return new Map(r.rows.map((row) => [row.external_id, row.included]))
}

// ── the scope itself ──────────────────────────────────────────────────────────

export interface ScopePick {
  readonly externalId: string
  readonly label: string
  readonly included: boolean
  /** Synced right now. */
  readonly linked: boolean
}

export interface ScopeView {
  readonly mode: Binding["scopeMode"]
  /** "newest": how many stay in sync. */
  readonly limit: number | null
  /** Remote objects can be listed and picked (the connector has `browse`). */
  readonly canBrowse: boolean
  /** Remote objects synced right now. */
  readonly imported: number
  readonly picks: ReadonlyArray<ScopePick>
}

export const scopeView = async (orgId: string, bindingId: string): Promise<ScopeView> => {
  const { binding, object } = await load(orgId, bindingId)
  const imported = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM integration_link
      WHERE binding_id = $1 AND remote_deleted_at IS NULL AND external_id IS NOT NULL`,
    [binding.id],
  )
  const picks = await pool.query<{
    external_id: string
    included: boolean
    label: string | null
    record_id: string | null
  }>(
    `SELECT p.external_id, p.included, p.label, l.record_id::text AS record_id
       FROM integration_pick p
       LEFT JOIN integration_link l ON l.binding_id = p.binding_id
             AND l.external_id = p.external_id AND l.remote_deleted_at IS NULL
      WHERE p.binding_id = $1
      ORDER BY p.created_at DESC, p.external_id LIMIT 1000`,
    [binding.id],
  )
  const titles = await recordTitles(
    orgId,
    picks.rows.flatMap((p) => (p.record_id ? [p.record_id] : [])),
  )
  return {
    mode: binding.scopeMode,
    limit: binding.scopeLimit,
    canBrowse: Boolean(object.browse),
    imported: imported.rows[0]?.n ?? 0,
    picks: picks.rows.map((p) => ({
      externalId: p.external_id,
      label: (p.record_id && titles.get(p.record_id)) || p.label || p.external_id,
      included: p.included,
      linked: p.record_id !== null,
    })),
  }
}

/**
 * Switch the Records scope. Going to "selected" keeps what is already synced
 * (every linked object becomes a pick) — nothing disappears until a member
 * unpicks it. "newest" needs a list to read the newest from and a limit; what
 * falls outside it stays, frozen. Either way the next pull re-applies the scope.
 */
export const setScopeMode = async (
  orgId: string,
  bindingId: string,
  mode: ScopeMode,
  limit: number | null = null,
): Promise<void> => {
  const { binding, object } = await load(orgId, bindingId)
  const n = mode === "newest" ? Math.floor(limit ?? Number.NaN) : null
  if (mode === "newest") {
    if (!object.browse) throw new MappingInvalid("BROWSE_UNSUPPORTED")
    if (n === null || !Number.isFinite(n) || n < 1 || n > MAX_NEWEST)
      throw new MappingInvalid("BAD_LIMIT", String(MAX_NEWEST))
  }
  if (mode === binding.scopeMode && (mode !== "newest" || n === binding.scopeLimit)) return
  await assertIdle(binding.id)
  if (mode === "selected")
    await pool.query(
      `INSERT INTO integration_pick (binding_id, org_id, external_id, included)
       SELECT binding_id, org_id, external_id, true FROM integration_link
        WHERE binding_id = $1 AND remote_deleted_at IS NULL AND external_id IS NOT NULL
       ON CONFLICT (binding_id, external_id) DO NOTHING`,
      [binding.id],
    )
  await pool.query(
    `UPDATE integration_binding
        SET scope_mode = $2, scope_limit = COALESCE($3, scope_limit), scope_ids = NULL,
            updated_at = now()
      WHERE id = $1`,
    [binding.id, mode, n],
  )
  const updated = await bindingById(binding.id)
  if (updated) await restartPull(updated)
}

export interface PickChange {
  readonly externalId: string
  /** The remote title, kept so the pick list reads without asking the provider. */
  readonly label?: string | null
  /** include = pick it; exclude = never sync it; clear = follow the scope. */
  readonly state: "include" | "exclude" | "clear"
}

/**
 * Pick, exclude or un-pick remote objects, and act on it right away: what is now
 * in scope is fetched, what left it is let go. Refused for a linked object with
 * local edits still waiting to be pushed — letting it go would drop them.
 */
export const setPicks = async (
  orgId: string,
  bindingId: string,
  changes: ReadonlyArray<PickChange>,
): Promise<{ readonly fetched: number; readonly released: number }> => {
  const { binding, connector, conn } = await connected(orgId, bindingId)
  if (changes.length > MAX_PICKS_PER_CALL) throw new MappingInvalid("TOO_MANY")
  const ids = [...new Set(changes.map((c) => c.externalId).filter((id) => id.trim() !== ""))]
  if (ids.length === 0) return { fetched: 0, released: 0 }

  const pending = await pool.query<{ external_id: string }>(
    `SELECT DISTINCT l.external_id FROM integration_pending_change p
       JOIN integration_link l ON l.id = p.link_id
      WHERE l.binding_id = $1 AND l.external_id = ANY($2::text[])`,
    [binding.id, ids],
  )
  if (pending.rows.length > 0)
    throw new MappingInvalid(
      "PENDING_CHANGES",
      pending.rows.map((r) => r.external_id),
    )

  for (const c of changes) {
    if (c.state === "clear") {
      await pool.query(`DELETE FROM integration_pick WHERE binding_id = $1 AND external_id = $2`, [
        binding.id,
        c.externalId,
      ])
      continue
    }
    await pool.query(
      `INSERT INTO integration_pick (binding_id, org_id, external_id, included, label)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (binding_id, external_id) DO UPDATE SET
         included = EXCLUDED.included, label = COALESCE(EXCLUDED.label, integration_pick.label)`,
      [binding.id, orgId, c.externalId, c.state === "include", c.label ?? null],
    )
  }

  const wanted = await inScope(binding, ids)
  const linked = await liveLinks(binding.id, ids)
  const excludedNow = new Set(changes.filter((c) => c.state === "exclude").map((c) => c.externalId))
  const ref = connector.ref(conn)
  let fetched = 0
  let released = 0
  for (const id of ids) {
    if (wanted.has(id)) {
      if (!linked.has(id)) {
        // Off: it comes in when the binding is enabled.
        if ((await enqueueFetch(binding, id)) !== null) fetched++
      }
    } else if (linked.has(id)) {
      // "newest": only an exclusion lets go; anything else out of the top N is
      // frozen, as a pull would leave it.
      if (binding.scopeMode === "newest" && !excludedNow.has(id)) continue
      await applyRemoteDeletion(binding, ref, id)
      released++
    }
  }
  return { fetched, released }
}

// ── picking from the remote list ──────────────────────────────────────────────

export interface RemoteItem {
  readonly externalId: string
  readonly label: string
  readonly detail: string | null
  readonly updatedAt: string | null
  /** Synced right now. */
  readonly linked: boolean
  /** The member's pick: true included, false excluded, null none. */
  readonly pick: boolean | null
}

const annotate = async (
  binding: Binding,
  object: AnySyncObject,
  records: ReadonlyArray<ExternalRecord>,
): Promise<RemoteItem[]> => {
  const ids = records.map((r) => r.externalId)
  const linked = await liveLinks(binding.id, ids)
  const picks = await picksOf(binding.id, ids)
  return records.map((ext) => ({
    externalId: ext.externalId,
    label: labelOf(object, ext),
    detail: detailOf(object, ext),
    updatedAt: ext.updatedAt ? ext.updatedAt.toISOString() : null,
    linked: linked.has(ext.externalId),
    pick: picks.get(ext.externalId) ?? null,
  }))
}

export const browseRemote = async (
  orgId: string,
  bindingId: string,
  req: { readonly search: string | null; readonly page: string | null },
): Promise<{ readonly items: ReadonlyArray<RemoteItem>; readonly nextPage: string | null }> => {
  const { binding, object, conn } = await connected(orgId, bindingId)
  if (!object.browse) throw new MappingInvalid("BROWSE_UNSUPPORTED")
  const page = await object.browse(conn, {
    search: req.search?.trim() || null,
    page: req.page,
    limit: BROWSE_PAGE,
  })
  return { items: await annotate(binding, object, page.records), nextPage: page.nextPage }
}

/** "Import the next N": pick the newest remote objects not synced or excluded yet. */
export const includeNext = async (
  orgId: string,
  bindingId: string,
  count: number,
): Promise<{ readonly added: number }> => {
  const { binding, object, conn } = await connected(orgId, bindingId)
  if (!object.browse) throw new MappingInvalid("BROWSE_UNSUPPORTED")
  const want = Math.max(1, Math.min(MAX_PICKS_PER_CALL, Math.floor(count)))
  const chosen: PickChange[] = []
  let page: string | null = null
  // Bounded: a corpus that is mostly picked already still ends.
  for (let i = 0; i < Math.ceil(want / BROWSE_PAGE) + 20 && chosen.length < want; i++) {
    const res = await object.browse(conn, { search: null, page, limit: BROWSE_PAGE })
    for (const item of await annotate(binding, object, res.records)) {
      if (chosen.length >= want) break
      if (item.linked || item.pick !== null) continue
      chosen.push({ externalId: item.externalId, label: item.label, state: "include" })
    }
    if (!res.nextPage) break
    page = res.nextPage
  }
  if (chosen.length > 0) await setPicks(orgId, bindingId, chosen)
  return { added: chosen.length }
}

// ── preview ───────────────────────────────────────────────────────────────────

export interface PreviewRow {
  readonly externalId: string
  readonly label: string
  /** Target field name → incoming value, in mapping order. */
  readonly values: ReadonlyArray<{ readonly field: string; readonly value: unknown }>
  /** Already synced into this target. */
  readonly linked: boolean
  /** The existing record the match key would link it to (a member concept). */
  readonly matches: string | null
}

/**
 * A few remote objects as a (possibly unsaved) mapping would bring them in.
 * Writes nothing.
 */
export const previewMapping = async (
  orgId: string,
  bindingId: string,
  input: MappingInput,
): Promise<ReadonlyArray<PreviewRow>> => {
  const { binding, object, conn } = await connected(orgId, bindingId)
  const sample = object.browse
    ? (await object.browse(conn, { search: null, page: null, limit: PREVIEW_SIZE })).records
    : (await object.pull(conn, { since: null, page: null })).records.slice(0, PREVIEW_SIZE)

  const mapped = input.conceptId
    ? Object.entries(input.fieldMap).filter(([, fieldId]) => Boolean(fieldId))
    : []
  const fieldNames = new Map<string, string>()
  if (input.conceptId && mapped.length > 0) {
    const r = await pool.query<{ id: string; name: string }>(
      `SELECT id::text, name FROM fields
        WHERE org_id = $1 AND concept_id::text = $2 AND id::text = ANY($3::text[])`,
      [orgId, input.conceptId, mapped.map(([, f]) => f)],
    )
    for (const row of r.rows) fieldNames.set(row.id, row.name)
  }
  const sameTarget = input.conceptId
    ? input.conceptId === binding.conceptId
    : binding.conceptId !== null && !(await isMemberConcept(binding))
  const linked = sameTarget
    ? await liveLinks(
        binding.id,
        sample.map((s) => s.externalId),
      )
    : new Set<string>()

  const matchField = input.conceptId && input.matchKey ? input.fieldMap[input.matchKey] : undefined
  const rows: PreviewRow[] = []
  for (const ext of sample) {
    const values = input.conceptId
      ? mapped.flatMap(([key, fieldId]) =>
          fieldNames.has(fieldId) && ext.values[key] !== undefined
            ? [{ field: fieldNames.get(fieldId) as string, value: ext.values[key] }]
            : [],
        )
      : object.concept.fields.flatMap((f) =>
          ext.values[f.key] !== undefined ? [{ field: f.name, value: ext.values[f.key] }] : [],
        )
    let matches: string | null = null
    const key = input.matchKey ? ext.values[input.matchKey] : undefined
    if (matchField && !linked.has(ext.externalId) && typeof key === "string" && key.trim()) {
      const r = await pool.query<{ record_id: string }>(
        `SELECT v.record_id::text AS record_id FROM record_versions v
           JOIN records rec ON rec.id = v.record_id
          WHERE v.org_id = $1 AND v.concept_id::text = $2 AND v.archived_at IS NULL
            AND rec.archived_at IS NULL
            AND lower(trim(v.state->>$3)) = lower(trim($4))
          ORDER BY v.version_seq DESC LIMIT 1`,
        [orgId, input.conceptId, matchField, key],
      )
      const hit = r.rows[0]?.record_id
      if (hit) matches = (await recordTitles(orgId, [hit])).get(hit) ?? "an existing record"
    }
    rows.push({
      externalId: ext.externalId,
      label: labelOf(object, ext),
      values,
      linked: linked.has(ext.externalId),
      matches,
    })
  }
  return rows
}

// ── one record ────────────────────────────────────────────────────────────────

/**
 * "Stop syncing this record": exclude its remote object from every binding that
 * links it. In a connector's own concept the record is archived (restorable); in
 * a member's concept it stays, unlinked and fully editable.
 */
export const stopSyncingRecord = async (orgId: string, recordId: string): Promise<number> => {
  const links = await pool.query<{ binding_id: string; external_id: string }>(
    `SELECT binding_id::text AS binding_id, external_id FROM integration_link
      WHERE org_id = $1 AND record_id::text = $2 AND remote_deleted_at IS NULL
        AND external_id IS NOT NULL`,
    [orgId, recordId],
  )
  if (links.rows.length === 0) throw new MappingInvalid("NOT_SYNCED")
  for (const l of links.rows)
    await setPicks(orgId, l.binding_id, [{ externalId: l.external_id, state: "exclude" }])
  return links.rows.length
}
