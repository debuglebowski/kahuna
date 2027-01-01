import { relations, sql } from "drizzle-orm"
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"

/**
 * BetterAuth identity tables. The SQL table names are `bauth_`-prefixed so they
 * visually group apart from the engine tables in the DB. The exported consts and
 * BetterAuth model keys stay unprefixed (`user`, `session`, …) — the Drizzle
 * adapter resolves each model by its schema key, so no `modelName` config is
 * needed and the rest of the codebase is unaffected.
 */

export const user = pgTable("bauth_user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
})

export const session = pgTable(
  "bauth_session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    activeOrganizationId: text("active_organization_id"),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
)

export const account = pgTable(
  "bauth_account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
)

export const verification = pgTable(
  "bauth_verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
)

export const organization = pgTable(
  "bauth_organization",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    logo: text("logo"),
    createdAt: timestamp("created_at").notNull(),
    metadata: text("metadata"),
  },
  (table) => [uniqueIndex("organization_slug_uidx").on(table.slug)],
)

export const member = pgTable(
  "bauth_member",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").default("member").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("member_organizationId_idx").on(table.organizationId),
    index("member_userId_idx").on(table.userId),
  ],
)

export const invitation = pgTable(
  "bauth_invitation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    status: text("status").default("pending").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("invitation_organizationId_idx").on(table.organizationId),
    index("invitation_email_idx").on(table.email),
  ],
)

/**
 * SSO providers — the `@better-auth/sso` plugin's OWN model, which is why this
 * one is spelled out field-for-field rather than designed. The drizzle adapter
 * resolves the model by EXPORT NAME (`ssoProvider`) and each field by PROPERTY
 * KEY, so neither may be renamed; only the SQL names below are ours to pick.
 *
 * `samlConfig` is declared because the plugin's schema declares it — this
 * deployment is OIDC-only and never writes it (see server/sso.ts).
 *
 * One provider per org is OUR constraint, not the plugin's: `providerId` is
 * globally unique, and `sso_provider_org_uq` makes `organizationId` unique too,
 * so a second provider for the same org fails in the DB rather than quietly
 * shadowing the first (better-auth resolves a provider by email domain and
 * takes the first match).
 */
export const ssoProvider = pgTable(
  "bauth_sso_provider",
  {
    id: text("id").primaryKey(),
    issuer: text("issuer").notNull(),
    // Bare email domain, or a comma-separated list. Better-auth matches the
    // domain of the address typed at sign-in against this to pick a provider.
    domain: text("domain").notNull(),
    // JSON blob holding clientId/clientSecret plus the discovered endpoints.
    // NOT encrypted — the plugin reads it directly; see the note in server/sso.ts.
    oidcConfig: text("oidc_config"),
    samlConfig: text("saml_config"),
    // The user who registered it (attribution). Nullable in the plugin's schema.
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull().unique(),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    // The plugin's field once domain verification is on, which it is only while
    // a provider is declared in deployment config (server/deploymentIdp.ts).
    // That provider never has a row; one registered in Settings is never
    // verified (no DNS flow here), so false is the honest default.
    domainVerified: boolean("domain_verified").notNull().default(false),
  },
  (table) => [
    uniqueIndex("sso_provider_org_uq").on(table.organizationId),
    index("sso_provider_domain_idx").on(table.domain),
  ],
)

/**
 * Which sign-in methods an org accepts. An ABSENT row means the defaults below
 * — password on, SSO off — so existing orgs need no backfill and a deployment
 * that never touches SSO behaves exactly as it did before.
 *
 * Both false is rejected at the write path (server/sso.ts), never in the DB: a
 * CHECK constraint would be the obvious guard but it can't express "…and the
 * org still has a registered provider", so the whole rule lives in one place
 * rather than half here and half there.
 */
export const orgAuthSettings = pgTable("org_auth_settings", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  passwordEnabled: boolean("password_enabled").notNull().default(true),
  ssoEnabled: boolean("sso_enabled").notNull().default(false),
  // Owners may sign in with a password even when `password_enabled` is off (the
  // recovery path). Off = owners are bound by the same toggles as everyone.
  ownerPasswordFallback: boolean("owner_password_fallback").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
})

/**
 * Per-org overrides for the integration knobs that used to be env-only
 * (`GOOGLE_SYNC_ENABLED`, `ANALYTICS_CACHE_TTL_MS`, …). The env vars survive as
 * the DEPLOYMENT DEFAULT; a row here refines it for one org.
 *
 * Every column is NULLABLE with no default, and that is load-bearing. With
 * `notNull().default(...)` — the shape `orgAuthSettings` above uses — the moment
 * an admin flips ONE toggle the row materializes and the column defaults
 * silently override the env default for the other seven. A deployment shipping
 * `GOOGLE_SYNC_ENABLED=0` would see Google sync switch itself back on the first
 * time someone touched the Linear toggle. NULL = "inherit the deployment
 * default", so an absent row and an absent value are the same case and there is
 * exactly one fallback path (server/integrationSettings.ts).
 *
 * Ranges are validated at the write path, not by CHECK constraints, for the same
 * reason spelled out on `orgAuthSettings`: one place, not two. The accessor also
 * clamps on read, so a row hand-edited in psql can't produce a NaN TTL.
 */
export const orgIntegrationSettings = pgTable("org_integration_settings", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  googleWatchEnabled: boolean("google_watch_enabled"),
  slackSyncEnabled: boolean("slack_sync_enabled"),
  posthogSyncEnabled: boolean("posthog_sync_enabled"),
  apolloEnrichCacheEnabled: boolean("apollo_enrich_cache_enabled"),
  apolloEnrichCacheTtlDays: integer("apollo_enrich_cache_ttl_days"),
  analyticsCacheTtlMs: integer("analytics_cache_ttl_ms"),
  // Capabilities the org enabled per OAuth integration, `{ google: ["calendar"] }`.
  // NULL (or a missing key) = the registry defaults, which are least-privilege
  // (server/integrations/capabilities.ts). A top-level OBJECT, not an array, so
  // there is no array-literal-vs-JSON trap on write.
  enabledCapabilities: jsonb("enabled_capabilities").$type<Record<string, string[]>>(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
})

export const googleConnection = pgTable(
  "google_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    googleAccountId: text("google_account_id"),
    email: text("email"),
    scopes: text("scopes").notNull().default(""),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    status: text("status").notNull().default("connected"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastError: text("last_error"),
    // Gmail→Email concept mapping (`{ logicalKey -> field id }`). Calendar's lives
    // on its `integration_binding` row; Gmail is disabled and not yet migrated.
    gmailConceptId: text("gmail_concept_id"),
    gmailFieldMap: jsonb("gmail_field_map").$type<Record<string, string>>().notNull().default({}),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("google_connection_org_user_uq").on(table.orgId, table.userId),
    index("google_connection_status_idx").on(table.status),
  ],
)

export const googleOAuthState = pgTable(
  "google_oauth_state",
  {
    state: text("state").primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    scopes: text("scopes").notNull(),
    returnTo: text("return_to").notNull().default("/settings/integrations"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("google_oauth_state_exp_idx").on(table.expiresAt),
    index("google_oauth_state_user_idx").on(table.orgId, table.userId),
  ],
)

export const googleCalendarSync = pgTable(
  "google_calendar_sync",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => googleConnection.id, { onDelete: "cascade" }),
    calendarId: text("calendar_id").notNull().default("primary"),
    // Push-watch state only. The sync cursor (syncToken), last sync and last
    // error live on the calendar's `integration_binding`.
    watchChannelId: text("watch_channel_id"),
    watchResourceId: text("watch_resource_id"),
    watchToken: text("watch_token"),
    watchExpiresAt: timestamp("watch_expires_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("google_calendar_sync_conn_calendar_uq").on(table.connectionId, table.calendarId),
    index("google_calendar_watch_exp_idx").on(table.watchExpiresAt),
  ],
)

export const googleGmailSync = pgTable(
  "google_gmail_sync",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => googleConnection.id, { onDelete: "cascade" }),
    historyId: text("history_id"),
    watchExpiration: timestamp("watch_expiration", { withTimezone: true }),
    lastFullSyncAt: timestamp("last_full_sync_at", { withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("google_gmail_sync_conn_uq").on(table.connectionId),
    index("google_gmail_watch_exp_idx").on(table.watchExpiration),
  ],
)

export const googleGmailThread = pgTable(
  "google_gmail_thread",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => googleConnection.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    threadId: text("thread_id").notNull(),
    historyId: text("history_id"),
    subject: text("subject"),
    snippet: text("snippet"),
    fromEmail: text("from_email"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    labelIds: jsonb("label_ids").notNull().default([]),
    raw: jsonb("raw").notNull().default({}),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("google_gmail_thread_provider_uq").on(table.connectionId, table.threadId),
    index("google_gmail_thread_list_idx").on(table.orgId, table.userId, table.lastMessageAt),
  ],
)

export const googleGmailMessage = pgTable(
  "google_gmail_message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => googleConnection.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    messageId: text("message_id").notNull(),
    threadId: text("thread_id").notNull(),
    historyId: text("history_id"),
    subject: text("subject"),
    fromEmail: text("from_email"),
    toEmail: text("to_email"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    snippet: text("snippet"),
    labelIds: jsonb("label_ids").notNull().default([]),
    payload: jsonb("payload").notNull().default({}),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    raw: jsonb("raw").notNull().default({}),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("google_gmail_message_provider_uq").on(table.connectionId, table.messageId),
    index("google_gmail_message_thread_idx").on(table.connectionId, table.threadId),
  ],
)

export const googleObjectLink = pgTable(
  "google_object_link",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    providerKind: text("provider_kind").notNull(),
    providerId: text("provider_id").notNull(),
    recordId: text("record_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("google_object_link_uq").on(
      table.orgId,
      table.userId,
      table.providerKind,
      table.providerId,
      table.recordId,
    ),
    index("google_object_link_record_idx").on(table.orgId, table.recordId),
  ],
)

export const googleNotification = pgTable(
  "google_notification",
  {
    key: text("key").primaryKey(),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("google_notification_exp_idx").on(table.expiresAt)],
)

export const googleAuditLog = pgTable(
  "google_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    connectionId: uuid("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("google_audit_log_org_idx").on(table.orgId, table.createdAt),
    // Retention purge scans by age alone, which the (org_id, created_at) index can't serve.
    index("google_audit_log_created_idx").on(table.createdAt),
  ],
)

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  members: many(member),
  invitations: many(invitation),
}))

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}))

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}))

export const organizationRelations = relations(organization, ({ many }) => ({
  members: many(member),
  invitations: many(invitation),
}))

export const memberRelations = relations(member, ({ one }) => ({
  organization: one(organization, {
    fields: [member.organizationId],
    references: [organization.id],
  }),
  user: one(user, {
    fields: [member.userId],
    references: [user.id],
  }),
}))

export const invitationRelations = relations(invitation, ({ one }) => ({
  organization: one(organization, {
    fields: [invitation.organizationId],
    references: [organization.id],
  }),
  user: one(user, {
    fields: [invitation.inviterId],
    references: [user.id],
  }),
}))

/**
 * PostHog integration — the first non-Google connector and the template the
 * later key-based integrations (Linear/Slack/Apollo/Clay) inherit. Unlike
 * Google (per-(org,user) OAuth), PostHog auth is a project API key stored
 * ENCRYPTED at the ORG level: one connection per org. Tables mirror the
 * `google_*` conventions (snake_case SQL names, withTimezone timestamps,
 * `$onUpdate` updatedAt, jsonb raw payloads).
 */
export const posthogConnection = pgTable(
  "posthog_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The user who connected — kept for audit/attribution; the connection is
    // org-scoped (uniqueness is on org_id alone).
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Full API base URL, e.g. https://us.posthog.com — region presets resolve
    // to a host, self-host allows any https origin.
    host: text("host").notNull(),
    region: text("region").notNull().default("us"),
    projectId: text("project_id").notNull(),
    projectName: text("project_name"),
    apiKey: text("api_key"),
    // Per-connection secret for the inbound webhook receiver (so PostHog's
    // unauthenticated POSTs can be mapped back to an org).
    webhookToken: text("webhook_token"),
    status: text("status").notNull().default("connected"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("posthog_connection_org_uq").on(table.orgId),
    uniqueIndex("posthog_connection_webhook_token_uq").on(table.webhookToken),
    index("posthog_connection_status_idx").on(table.status),
  ],
)

/**
 * Synced per-person product-usage metrics, keyed by (org, distinct_id). One row
 * per PostHog person; `email` is denormalized so callers can match a person to
 * a Kahuna record version by email OR distinct_id without re-parsing properties.
 */
export const posthogPersonMetric = pgTable(
  "posthog_person_metric",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => posthogConnection.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    distinctId: text("distinct_id").notNull(),
    personId: text("person_id"),
    email: text("email"),
    name: text("name"),
    properties: jsonb("properties").notNull().default({}),
    eventCount: integer("event_count").notNull().default(0),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    raw: jsonb("raw").notNull().default({}),
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("posthog_person_metric_org_distinct_uq").on(table.orgId, table.distinctId),
    index("posthog_person_metric_email_idx").on(table.orgId, table.email),
  ],
)

/** Dedupe + audit trail for the inbound webhook receiver. */
export const posthogWebhookEvent = pgTable(
  "posthog_webhook_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id"),
    connectionId: uuid("connection_id"),
    dedupeKey: text("dedupe_key").notNull(),
    eventName: text("event_name"),
    distinctId: text("distinct_id"),
    payload: jsonb("payload").notNull().default({}),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("posthog_webhook_event_dedupe_uq").on(table.dedupeKey),
    index("posthog_webhook_event_org_idx").on(table.orgId, table.receivedAt),
    index("posthog_webhook_event_received_idx").on(table.receivedAt),
  ],
)

export const posthogAuditLog = pgTable(
  "posthog_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    connectionId: uuid("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("posthog_audit_log_org_idx").on(table.orgId, table.createdAt),
    // Retention purge scans by age alone, which the (org_id, created_at) index can't serve.
    index("posthog_audit_log_created_idx").on(table.createdAt),
  ],
)

/**
 * Linear integration — a key-based connector built on the PostHog template.
 * Auth is a Linear personal API key stored ENCRYPTED at the ORG level (one
 * connection per org). `webhook_token` routes inbound webhook POSTs back to an
 * org (like PostHog), while `webhook_secret` (also encrypted) is the shared
 * secret Linear signs each delivery with — verified as an HMAC-SHA256 over the
 * raw body. Tables follow the `posthog_*` conventions.
 */
export const linearConnection = pgTable(
  "linear_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The user who connected — kept for audit/attribution; the connection is
    // org-scoped (uniqueness is on org_id alone).
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Linear personal API key, encrypted at rest (nulled on disconnect).
    token: text("token"),
    // Per-connection routing token embedded in the webhook URL so Linear's
    // POSTs can be mapped back to this org before signature verification.
    webhookToken: text("webhook_token"),
    // Shared signing secret for inbound webhook HMAC verification, encrypted.
    webhookSecret: text("webhook_secret"),
    // The Linear user the key authenticates as (from the `viewer` query).
    viewerId: text("viewer_id"),
    viewerName: text("viewer_name"),
    status: text("status").notNull().default("connected"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("linear_connection_org_uq").on(table.orgId),
    uniqueIndex("linear_connection_webhook_token_uq").on(table.webhookToken),
    index("linear_connection_status_idx").on(table.status),
  ],
)

/**
 * Zero CRM (zero.inc) — one org-wide API-key connection bound to ONE Zero
 * workspace. No mirror/audit tables of its own: companies, contacts and deals
 * sync through `integration_binding`/`integration_link` like every connector.
 */
export const zeroConnection = pgTable(
  "zero_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The member who connected — synced writes are attributed to them.
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Zero API key, encrypted at rest (nulled on disconnect).
    token: text("token"),
    workspaceId: text("workspace_id").notNull(),
    workspaceName: text("workspace_name"),
    status: text("status").notNull().default("connected"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("zero_connection_org_uq").on(table.orgId),
    index("zero_connection_status_idx").on(table.status),
  ],
)

export const linearAuditLog = pgTable(
  "linear_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    connectionId: uuid("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("linear_audit_log_org_idx").on(table.orgId, table.createdAt),
    // Retention purge scans by age alone, which the (org_id, created_at) index can't serve.
    index("linear_audit_log_created_idx").on(table.createdAt),
  ],
)

/**
 * Slack integration — an OAuth connector built on the same scaffold, but unlike
 * the key-based PostHog/Linear ones it uses Slack OAuth v2: a workspace admin
 * installs the app and we exchange the code for a bot token (xoxb). The token is
 * stored ENCRYPTED, one connection per ORG (the chosen default — a single
 * workspace per org), with `team_id` recorded so inbound Events API / slash /
 * interactivity POSTs (which carry a team id, not an org) route back here. The
 * OAuth handshake mirrors `google_oauth_state`. Tables follow the
 * `posthog_*`/`linear_*` conventions. KM automation/record version wiring is DEFERRED.
 */
export const slackConnection = pgTable(
  "slack_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The user who installed the app — kept for audit/attribution; the
    // connection is org-scoped (uniqueness is on org_id alone).
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Slack workspace id (T...) — routes inbound events back to this org.
    teamId: text("team_id").notNull(),
    teamName: text("team_name"),
    // Enterprise Grid org id, if the install is on an enterprise workspace.
    enterpriseId: text("enterprise_id"),
    appId: text("app_id"),
    // The bot's own user id (U...) so its own messages can be ignored.
    botUserId: text("bot_user_id"),
    // The installing Slack user (authed_user.id).
    authedUserId: text("authed_user_id"),
    // Bot OAuth token (xoxb-...), encrypted at rest (nulled on disconnect).
    botToken: text("bot_token"),
    scopes: text("scopes").notNull().default(""),
    status: text("status").notNull().default("connected"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("slack_connection_org_uq").on(table.orgId),
    // A Slack workspace maps to exactly one org so inbound POSTs route unambiguously.
    uniqueIndex("slack_connection_team_uq").on(table.teamId),
    index("slack_connection_status_idx").on(table.status),
  ],
)

/**
 * Per-user Slack tokens, LAYERED on top of the org bot install above. The org bot
 * (`slack_connection`) handles inbound-event routing and app-authored posts; this
 * table holds each member's OAuth `user_scope` token (xoxp), so KM can act AS the
 * person (post/search/status/reminders) rather than as the bot. Keyed per
 * (org, user) like `google_connection` — NOT tied to a workspace `team_id`
 * uniqueness, and intentionally NOT FK'd to `slack_connection.id` (the bot row
 * persists on disconnect, only its token is nulled). The same human can link a
 * different Slack identity per org.
 */
export const slackUserConnection = pgTable(
  "slack_user_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Slack workspace the token belongs to — verified against the org bot's team.
    teamId: text("team_id").notNull(),
    // The Slack user this token authenticates as (from auth.test / authed_user.id).
    slackUserId: text("slack_user_id"),
    slackUserName: text("slack_user_name"),
    // User OAuth token (xoxp-...), encrypted at rest (nulled on disconnect).
    userToken: text("user_token"),
    scopes: text("scopes").notNull().default(""),
    status: text("status").notNull().default("connected"),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("slack_user_connection_org_user_uq").on(table.orgId, table.userId),
    index("slack_user_connection_status_idx").on(table.status),
  ],
)

/** OAuth-state handshake rows for the connect→callback redirect (mirrors google). */
export const slackOAuthState = pgTable(
  "slack_oauth_state",
  {
    state: text("state").primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    // Which flow this handshake belongs to: 'install' (org bot, default) or
    // 'user' (per-user xoxp token) — the callback branches on this.
    kind: text("kind").notNull().default("install"),
    returnTo: text("return_to").notNull().default("/settings/integrations"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("slack_oauth_state_exp_idx").on(table.expiresAt),
    index("slack_oauth_state_user_idx").on(table.orgId, table.userId),
  ],
)

/** Cached workspace channels (from conversations.list) for pickers/automations. */
export const slackChannel = pgTable(
  "slack_channel",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => slackConnection.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    channelId: text("channel_id").notNull(),
    name: text("name"),
    isPrivate: boolean("is_private").notNull().default(false),
    isArchived: boolean("is_archived").notNull().default(false),
    raw: jsonb("raw").notNull().default({}),
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("slack_channel_conn_channel_uq").on(table.connectionId, table.channelId),
    index("slack_channel_org_name_idx").on(table.orgId, table.name),
  ],
)

/**
 * Inbound Events API dedup + log, keyed by Slack's `event_id`. Slack retries
 * deliveries it doesn't get a 2xx for within 3s, so the same event_id can arrive
 * multiple times — the unique key makes reprocessing idempotent. Mirrors the
 * `linear_webhook_event`/`posthog_webhook_event` shape.
 */
export const slackEvent = pgTable(
  "slack_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id"),
    connectionId: uuid("connection_id"),
    dedupeKey: text("dedupe_key").notNull(),
    teamId: text("team_id"),
    eventType: text("event_type"),
    payload: jsonb("payload").notNull().default({}),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("slack_event_dedupe_uq").on(table.dedupeKey),
    index("slack_event_org_idx").on(table.orgId, table.receivedAt),
    index("slack_event_received_idx").on(table.receivedAt),
  ],
)

export const slackAuditLog = pgTable(
  "slack_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    connectionId: uuid("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("slack_audit_log_org_idx").on(table.orgId, table.createdAt),
    // Retention purge scans by age alone, which the (org_id, created_at) index can't serve.
    index("slack_audit_log_created_idx").on(table.createdAt),
  ],
)

/**
 * Apollo.io integration — a key-based connector on the PostHog/Linear template.
 * Auth is an Apollo API key stored ENCRYPTED at the ORG level (one connection
 * per org). Unlike PostHog/Linear there is no synced object mirror: Apollo is
 * used on-demand (enrich a record version, search people, bulk-import results). Only
 * the encrypted key + an optional, purgeable enrichment cache are persisted —
 * see the compliance note in `apollo.ts`. Tables follow the `posthog_*`/
 * `linear_*` conventions.
 */
export const apolloConnection = pgTable(
  "apollo_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The user who connected — kept for audit/attribution; the connection is
    // org-scoped (uniqueness is on org_id alone).
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Apollo API key, encrypted at rest (nulled on disconnect).
    apiKey: text("api_key"),
    status: text("status").notNull().default("connected"),
    // When the key last passed the /auth/health validation.
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("apollo_connection_org_uq").on(table.orgId),
    index("apollo_connection_status_idx").on(table.status),
  ],
)

/**
 * Optional, credit-conserving enrichment cache: a normalized Apollo person keyed
 * by (org, lookup key). Read-through with a TTL (see `apollo.ts`); purged on
 * disconnect for data minimization. Disable with APOLLO_ENRICH_CACHE_ENABLED=0.
 */
export const apolloEnrichmentCache = pgTable(
  "apollo_enrichment_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Deterministic, order-independent key derived from the match query.
    lookupKey: text("lookup_key").notNull(),
    person: jsonb("person").notNull().default({}),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("apollo_enrichment_cache_org_key_uq").on(table.orgId, table.lookupKey),
    index("apollo_enrichment_cache_fetched_idx").on(table.orgId, table.fetchedAt),
  ],
)

export const apolloAuditLog = pgTable(
  "apollo_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    connectionId: uuid("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("apollo_audit_log_org_idx").on(table.orgId, table.createdAt),
    // Retention purge scans by age alone, which the (org_id, created_at) index can't serve.
    index("apollo_audit_log_created_idx").on(table.createdAt),
  ],
)

/**
 * Clay integration — an ASYNC, webhook/table-centric connector (the distinctive
 * one of the five). Clay is not request/response: KM pushes a row into a Clay
 * table via an inbound webhook URL, Clay enriches it, then Clay POSTs the
 * enriched result back to a KM callback endpoint. Auth is therefore split:
 *   - `tableWebhookUrl` — Clay-hosted inbound URL KM writes rows to (a secret in
 *     itself; anyone holding it can write the table) → stored ENCRYPTED.
 *   - `apiKey` — optional Clay REST key for future pull/list use → ENCRYPTED.
 *   - `callbackSecret` — KM-generated bearer secret Clay must echo on callbacks;
 *     verified timing-safe → stored ENCRYPTED, surfaced (decrypted) in the
 *     callback URL the operator pastes into Clay.
 * Net-new rows (Clay rows with no matching KM job) optionally auto-create
 * record versions onto `newRowConceptId` via `newRowMapping` ({clayColumn → fieldId});
 * when unconfigured they are logged for review (see the open question in
 * `clay.ts`). Tables follow the `apollo_*`/`linear_*` conventions. GENERIC: all
 * mapping is by field id — no concept/field-name hardcoding.
 */
export const clayConnection = pgTable(
  "clay_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The user who connected — kept for audit/attribution and used as the actor
    // for engine writes during session-less callbacks. Connection is org-scoped.
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Clay inbound table-webhook URL KM POSTs rows to, encrypted (nulled on disconnect).
    tableWebhookUrl: text("table_webhook_url"),
    // Optional Clay REST API key, encrypted (nulled on disconnect).
    apiKey: text("api_key"),
    // KM-generated secret Clay must present on callbacks, encrypted; the
    // decrypted value is embedded in the callback URL shown to the operator.
    callbackSecret: text("callback_secret"),
    // Net-new row auto-create target (optional): a concept + {clayColumn → fieldId}.
    newRowConceptId: text("new_row_concept_id"),
    newRowMapping: jsonb("new_row_mapping").notNull().default({}),
    status: text("status").notNull().default("connected"),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).defaultNow().notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("clay_connection_org_uq").on(table.orgId),
    index("clay_connection_status_idx").on(table.status),
  ],
)

/**
 * Correlation table for the async round-trip. `pushRow` inserts one row per
 * outbound write; its `id` is the correlation id KM embeds in the Clay row and
 * Clay echoes back on callback. `recordVersionId` is the KM record version being enriched
 * (null for create-jobs); `mapping` is {clayColumn → fieldId} used to project
 * the callback's enriched columns back onto record version fields.
 */
export const clayJob = pgTable(
  "clay_job",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => clayConnection.id, { onDelete: "cascade" }),
    // KM record version being enriched (null for a net-new create job).
    recordVersionId: text("record_version_id"),
    // Target concept (the record version's concept for enrich; the create target otherwise).
    conceptId: text("concept_id"),
    mapping: jsonb("mapping").notNull().default({}),
    direction: text("direction").notNull().default("enrich"),
    status: text("status").notNull().default("pending"),
    lastError: text("last_error"),
    pushedAt: timestamp("pushed_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("clay_job_org_idx").on(table.orgId, table.pushedAt),
    index("clay_job_status_idx").on(table.status),
    index("clay_job_pushed_idx").on(table.pushedAt),
    index("clay_job_record_version_idx").on(table.recordVersionId),
  ],
)

/**
 * Inbound callback dedup + log, keyed by a per-connection delivery key (Clay's
 * delivery id when present, else a sha of the raw body). Clay may re-deliver, so
 * the unique key makes write-back idempotent. Mirrors `slack_event`.
 */
export const clayNotification = pgTable(
  "clay_notification",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id"),
    connectionId: uuid("connection_id"),
    dedupeKey: text("dedupe_key").notNull(),
    jobId: text("job_id"),
    kind: text("kind"),
    payload: jsonb("payload").notNull().default({}),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("clay_notification_dedupe_uq").on(table.dedupeKey),
    index("clay_notification_org_idx").on(table.orgId, table.receivedAt),
    index("clay_notification_received_idx").on(table.receivedAt),
  ],
)

export const clayAuditLog = pgTable(
  "clay_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    connectionId: uuid("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("clay_audit_log_org_idx").on(table.orgId, table.createdAt),
    // Retention purge scans by age alone, which the (org_id, created_at) index can't serve.
    index("clay_audit_log_created_idx").on(table.createdAt),
  ],
)

// ── generic connector substrate ─────────────────────────────────────────────────
//
// Every connector (server/integrations/connector.ts) shares these instead of
// growing its own mirror/dedupe/audit tables. A connector keeps only its
// credential table (`<x>_connection`) and any provider-private state.

/**
 * One synced object type of one connection, bound to the concept it mirrors
 * into: e.g. (zero, connection X, "deal") → concept "Zero - Deal". Concepts and
 * fields are renameable, so the binding pins ids (`concept_id`, `field_map` =
 * {connector field key → field id}) and never matches by name again.
 *
 * `mode`: `one_way` (remote → Kahuna, synced fields locked) or `two_way` (local
 * edits to the connector's writable fields are queued and pushed).
 * `cursor`: the connector's opaque incremental-pull position.
 */
export const integrationBinding = pgTable(
  "integration_binding",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    connector: text("connector").notNull(),
    // The connector's own connection row id (its table differs per connector).
    connectionId: text("connection_id").notNull(),
    objectType: text("object_type").notNull(),
    conceptId: text("concept_id"),
    fieldMap: jsonb("field_map").$type<Record<string, string>>().notNull().default({}),
    // Mapped into a member's own concept: the source key whose value finds an
    // existing record to link instead of creating a duplicate (e.g. "domain").
    matchKey: text("match_key"),
    mode: text("mode").notNull().default("one_way"),
    // Which remote objects sync: "all" (minus excluded picks), "selected"
    // (only included picks; see integration_pick) or "newest" (the scope_limit
    // most recently updated, minus excluded picks).
    scopeMode: text("scope_mode").notNull().default("all"),
    // "newest" only: how many remote objects stay in sync.
    scopeLimit: integer("scope_limit"),
    // "newest" only: the external ids in that top N, refreshed as each pull starts.
    scopeIds: jsonb("scope_ids").$type<string[]>(),
    // Off until a member turns it on: connecting never imports by itself — they
    // set Fields / Records, preview, then enable. Off = no pulls, fetches or pushes.
    enabled: boolean("enabled").notNull().default(false),
    cursor: jsonb("cursor"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastFullSyncAt: timestamp("last_full_sync_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("integration_binding_object_uq").on(
      table.connector,
      table.connectionId,
      table.objectType,
    ),
    index("integration_binding_org_idx").on(table.orgId, table.connector),
  ],
)

/**
 * A member's per-object choice for one remote object of a binding: `included`
 * (synced while the binding's scope is "selected") or excluded (never synced,
 * whatever the scope). Absent = follows the scope. `label` is the remote title
 * at pick time, so the list reads without asking the provider.
 */
export const integrationPick = pgTable(
  "integration_pick",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bindingId: uuid("binding_id")
      .notNull()
      .references(() => integrationBinding.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    externalId: text("external_id").notNull(),
    included: boolean("included").notNull(),
    label: text("label"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("integration_pick_uq").on(table.bindingId, table.externalId)],
)

/**
 * External object ↔ Kahuna record, per binding. Replaces the per-connector
 * mirror tables: the record IS the copy; this row only says which remote object
 * it is and what the remote looked like when we last agreed (`base_state`,
 * {field id → value}) — the base for two-way conflict detection.
 *
 * `record_id` is the lineage (`records.id`), stable across versions.
 * `external_id` is null for a record created locally whose remote create is
 * still queued (two-way); it is filled in when the push lands.
 */
export const integrationLink = pgTable(
  "integration_link",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bindingId: uuid("binding_id")
      .notNull()
      .references(() => integrationBinding.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    externalId: text("external_id"),
    recordId: uuid("record_id").notNull(),
    baseState: jsonb("base_state").$type<Record<string, unknown>>().notNull().default({}),
    externalUpdatedAt: timestamp("external_updated_at", { withTimezone: true }),
    // Set when the remote object was deleted (its record is archived, not purged).
    remoteDeletedAt: timestamp("remote_deleted_at", { withTimezone: true }),
    // Last full (snapshot) pull that saw this object — unseen after a complete
    // snapshot means deleted upstream.
    seenAt: timestamp("seen_at", { withTimezone: true }).defaultNow().notNull(),
    // The sync CREATED this record (vs adopting one that already existed): a reset
    // purges what it created and leaves adopted records in place, just unlinked.
    createdRecord: boolean("created_record").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("integration_link_external_uq").on(table.bindingId, table.externalId),
    uniqueIndex("integration_link_record_uq").on(table.bindingId, table.recordId),
    index("integration_link_record_idx").on(table.orgId, table.recordId),
  ],
)

/**
 * Two-way sync outbox: a local edit to a synced field, waiting to be pushed.
 * Written in the SAME transaction as the record edit (so an edit made while the
 * provider is unreachable is never lost), drained by the `integration.push` job.
 * One row per edit; the push coalesces to the newest value per field and deletes
 * only the rows it read, so an edit landing mid-push is pushed next time.
 */
export const integrationPendingChange = pgTable(
  "integration_pending_change",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => integrationLink.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    // Field id (not spec key) — what the record patch carried. null = record create.
    fieldId: text("field_id"),
    value: jsonb("value"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("integration_pending_change_link_idx").on(table.linkId, table.id)],
)

/**
 * A field both sides changed since they last agreed (or a local edit to an
 * object deleted upstream). The remote value wins on the record; the local one
 * is kept here until a member picks: keep theirs (resolve) or keep mine (re-push).
 */
export const integrationConflict = pgTable(
  "integration_conflict",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => integrationLink.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    recordId: uuid("record_id").notNull(),
    // "field" | "deleted"
    kind: text("kind").notNull().default("field"),
    fieldId: text("field_id"),
    localValue: jsonb("local_value"),
    remoteValue: jsonb("remote_value"),
    baseValue: jsonb("base_value"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // "local" | "remote"
    resolution: text("resolution"),
    resolvedBy: text("resolved_by"),
  },
  (table) => [
    index("integration_conflict_open_idx")
      .on(table.orgId, table.recordId)
      .where(sql`${table.resolvedAt} IS NULL`),
    check("integration_conflict_kind_ck", sql`${table.kind} IN ('field', 'deleted')`),
  ],
)

/** Inbound webhook dedupe, all connectors. A repeat delivery hits the unique key. */
export const integrationWebhookEvent = pgTable(
  "integration_webhook_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connector: text("connector").notNull(),
    orgId: text("org_id"),
    connectionId: text("connection_id"),
    dedupeKey: text("dedupe_key").notNull(),
    summary: jsonb("summary").notNull().default({}),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("integration_webhook_event_dedupe_uq").on(table.connector, table.dedupeKey),
    index("integration_webhook_event_received_idx").on(table.receivedAt),
  ],
)

/** Who did what through an integration, all connectors. */
export const integrationAuditLog = pgTable(
  "integration_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    connector: text("connector").notNull(),
    orgId: text("org_id").notNull(),
    userId: text("user_id"),
    connectionId: text("connection_id"),
    action: text("action").notNull(),
    status: text("status").notNull().default("ok"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("integration_audit_log_org_idx").on(table.orgId, table.connector, table.createdAt),
    index("integration_audit_log_created_idx").on(table.createdAt),
  ],
)

/**
 * ROLES FROM THE IDENTITY PROVIDER (server/idpRoles.ts). Deployment-level, not
 * per org: the mode is operator config, and a deployment holds one org.
 *
 * The persisted ACTIVATION EPOCH. One row (`id = 1`). `epoch` increases each time
 * the mode goes from off to on; that transition ends every human session once,
 * idempotently, across restarts and replicas (boot locks this row). `fingerprint`
 * is a hash of the active config: a change while on forces each person through a
 * fresh revalidation rather than ending sessions again.
 */
export const idpRoleActivation = pgTable("idp_role_activation", {
  id: integer("id").primaryKey().default(1),
  enabled: boolean("enabled").notNull().default(false),
  epoch: integer("epoch").notNull().default(0),
  fingerprint: text("fingerprint"),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Per HUMAN identity: the last verified role evidence. `verified_at` (Unix seconds,
 * the verified ID token's `iat`) is what every authenticated entry point checks
 * against the deadline; `refresh_token` (encrypted) is what revalidation spends.
 * `epoch` binds the row to one activation; `revision` fences concurrent writers.
 */
export const idpRoleIdentities = pgTable(
  "idp_role_identities",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    epoch: integer("epoch").notNull(),
    revision: integer("revision").notNull().default(0),
    verifiedAt: bigint("verified_at", { mode: "number" }),
    // Signed `iat` of the newest REFUSED sign-in (no mapped role). A mapped sign-in
    // must be newer, so an older assertion delivered late cannot undo a removal.
    deniedAt: bigint("denied_at", { mode: "number" }),
    grants: jsonb("grants").$type<string[]>().notNull().default([]),
    refreshToken: text("refresh_token"),
    fingerprint: text("fingerprint"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("idp_role_identities_subject_idx").on(t.subject)],
)

/**
 * The SESSION EPOCH: in managed mode a session is usable only if a verified IdP
 * sign-in minted it in the current epoch — a row here. Anything else (a session
 * from before activation, a password session from a replica still running with
 * the mode off) is refused. Cascades away with the session.
 */
export const idpRoleSessions = pgTable(
  "idp_role_sessions",
  {
    sessionId: text("session_id")
      .primaryKey()
      .references(() => session.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    epoch: integer("epoch").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idp_role_sessions_user_idx").on(t.userId)],
)
