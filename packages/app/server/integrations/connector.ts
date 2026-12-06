import type { ProvisionConceptSpec } from "./records"

/**
 * THE integration contract. Every connector — Linear, Google, Slack, PostHog,
 * Apollo, Clay, Zero, the next CRM — implements `Connector`, with whichever
 * facets it has:
 *
 *   sync     objects mirrored into managed concepts (one-way, or two-way via `push`)
 *   webhook  inbound deliveries → "these objects changed" (never trusted as data)
 *   actions  outbound commands (post a message, comment on a ticket, …)
 *   enrich   fill a record's fields from the provider (sync or async round-trip)
 *
 * The generic machinery (`sync.ts`, `registry.ts`, the job queue) owns
 * everything connectors used to re-implement: provisioning, external-id ↔
 * record links, cursors, deletions, dedupe, retries, audit. A connector only
 * knows how to talk to its provider.
 *
 * `C` is the connector's own connection row (its credential table differs per
 * connector); `ref` projects it onto the fields the machinery needs.
 */

/** The parts of any connection row the generic machinery reads. */
export interface ConnectionRef {
  readonly id: string
  readonly orgId: string
  /** The member who connected — synced writes are attributed to them. */
  readonly userId: string
}

/** One remote object, as the connector reads it. */
export interface ExternalRecord {
  readonly externalId: string
  /** Remote last-modified time, when the provider has one. */
  readonly updatedAt?: Date | null
  /**
   * Values keyed by the object's `concept.fields[].key`. `undefined` (or absent)
   * = not provided, leave the field alone; `null` = cleared upstream, clear it.
   * Dates as ISO strings.
   */
  readonly values: Readonly<Record<string, unknown>>
}

/** One page of a pull. */
export interface PullPage {
  readonly records: ReadonlyArray<ExternalRecord>
  /** Objects the provider reports deleted (incremental feeds that carry them). */
  readonly deletedIds?: ReadonlyArray<string>
  /** Next page within this run, or null when the run is complete. */
  readonly nextPage: unknown | null
  /** When the run is complete: the position the NEXT incremental run starts from. */
  readonly nextSince?: unknown | null
}

export interface PullRequest {
  /**
   * null → a FULL snapshot: return every live object. After a complete full run
   * the machinery archives every linked record the snapshot didn't contain, so a
   * full pull must not filter. Otherwise → only what changed since then.
   */
  readonly since: unknown | null
  /** The page token from the previous page of this run, or null for the first. */
  readonly page: unknown | null
}

export interface SyncObject<C> {
  /** Stable id within the connector, e.g. "issue", "deal". Persisted on bindings. */
  readonly type: string
  /** The managed concept this object mirrors into. Must include `externalIdKey`. */
  readonly concept: ProvisionConceptSpec
  /** The `concept.fields[].key` holding the remote id (shown, `config.unique`). */
  readonly externalIdKey: string
  /**
   * A field key records were keyed by BEFORE this connector had links (or before
   * the external id changed). An unlinked record holding the incoming value under
   * this key is adopted instead of a duplicate being created.
   */
  readonly adoptByKey?: string
  /**
   * How deletions are learned. "snapshot" (default): a full pull returns EVERY
   * live object, so whatever it didn't return is archived. "feed": the provider
   * reports deletions itself (`PullPage.deletedIds`, `fetchOne` → null), and a
   * full pull may be windowed (e.g. "the last year") — absence means nothing.
   */
  readonly deletions?: "snapshot" | "feed"
  readonly pull: (conn: C, req: PullRequest) => Promise<PullPage>
  /** The current remote state, or null if it no longer exists. */
  readonly fetchOne: (conn: C, externalId: string) => Promise<ExternalRecord | null>
  /** Present when the object can sync two-way. */
  readonly push?: PushFacet<C>
  /**
   * List remote objects for a member to pick from (Records scope), newest first.
   * Optional: without it a binding can still exclude records, but not pick them.
   */
  readonly browse?: (conn: C, req: BrowseRequest) => Promise<BrowsePage>
}

export interface BrowseRequest {
  /** Free text the provider matches against the object's name, or null. */
  readonly search: string | null
  /** The token from the previous page, or null for the first. */
  readonly page: string | null
  readonly limit: number
}

export interface BrowsePage {
  readonly records: ReadonlyArray<ExternalRecord>
  readonly nextPage: string | null
}

/**
 * Two-way: write local edits back to the provider. Only `writable` fields are
 * editable locally (and only while the binding's mode is "two_way"); the rest
 * stay read-only. Each method returns the provider's state AFTER the write,
 * which is mirrored back as the new agreed base.
 */
export interface PushFacet<C> {
  /** `concept.fields[].key`s a member may edit on a two-way record. */
  readonly writable: ReadonlyArray<string>
  /**
   * Create the remote object from a record made locally. `values` holds every
   * writable field (by key, null = empty). Omit to keep creation provider-side.
   */
  readonly create?: (conn: C, values: Readonly<Record<string, unknown>>) => Promise<ExternalRecord>
  /** Apply `changes` (writable keys only, null = clear) to an existing object. */
  readonly update: (
    conn: C,
    externalId: string,
    changes: Readonly<Record<string, unknown>>,
  ) => Promise<ExternalRecord>
}

export interface WebhookChange {
  readonly objectType: string
  /** The changed object, or absent when the provider only says "something
   *  changed" (Calendar push) — then the object type is re-pulled incrementally. */
  readonly externalId?: string
}

/** What a verified delivery resolved to. */
export interface WebhookResult<C> {
  readonly conn: C
  /** Unique per delivery — a redelivery with the same key is dropped. */
  readonly dedupeKey: string
  /** Objects to re-fetch (or object types to re-pull). The payload itself is never written anywhere. */
  readonly changes: ReadonlyArray<WebhookChange>
  /** Kept with the dedupe row (ids + action names only, never payload text). */
  readonly summary?: Record<string, unknown>
}

export interface WebhookFacet<C> {
  /**
   * Route + verify one inbound delivery. Return a `Response` to answer it
   * directly (bad signature → 401, unknown connection → 404, a handshake, …);
   * otherwise the machinery dedupes, enqueues the re-fetches and answers 200.
   * Read the body ONCE, from `rawBody`.
   */
  readonly receive: (req: Request, rawBody: string) => Promise<WebhookResult<C> | Response>
}

export interface SyncFacet<C> {
  readonly objects: ReadonlyArray<SyncObject<C>>
  /** Incremental pull cadence per binding. Default 15 minutes. */
  readonly reconcileEveryMs?: number
  /** Full snapshot (deletion sweep) cadence per binding. Default 24 hours. */
  readonly fullEveryMs?: number
}

export interface Connector<C> {
  /** Stable id: "linear", "google.calendar", "zero". Persisted everywhere. */
  readonly id: string
  readonly label: string
  /** The connection row by its id, or null when it is gone or disconnected. */
  readonly connection: (id: string) => Promise<C | null>
  /** Every connected connection, all orgs — the reconcile tick walks these. */
  readonly activeConnections: () => Promise<ReadonlyArray<C>>
  readonly ref: (conn: C) => ConnectionRef
  readonly sync?: SyncFacet<C>
  readonly webhook?: WebhookFacet<C>
}

/** A connector of any connection type — what the registry stores. */
// biome-ignore lint/suspicious/noExplicitAny: the registry is heterogeneous by design; each connector is checked at its own definition.
export type AnyConnector = Connector<any>
// biome-ignore lint/suspicious/noExplicitAny: same — one object of any connector.
export type AnySyncObject = SyncObject<any>
