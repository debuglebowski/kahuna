import { randomUUID } from "node:crypto"
import type { GoogleStatus } from "@kahunalabs/contract"
import { and, eq } from "drizzle-orm"
import {
  googleAuditLog,
  googleCalendarSync,
  googleConnection,
  googleGmailMessage,
  googleGmailSync,
  googleGmailThread,
  googleNotification,
  googleOAuthState,
} from "#db"
import type { OrgScope } from "#engine"
import { db, pool } from "./db"
import { readEnabledCapabilitiesFor } from "./integrationCapabilities"
import { readIntegrationSettings } from "./integrationSettings"
import { type AuditEntry, writeAuditLog } from "./integrations/audit"
import {
  expandCapabilities,
  GOOGLE_CAPABILITIES,
  GOOGLE_SCOPES,
  gmailEnabled,
  hasCapability,
  scopesFor,
  splitGrantedScopes,
} from "./integrations/capabilities"
import type { Connector, ExternalRecord } from "./integrations/connector"
import { decryptToken, encryptToken, secretMatches } from "./integrations/crypto"
import { statusOf } from "./integrations/errors"
import { sleepBeforeRetry } from "./integrations/http"
import { redirect, safeReturnTo } from "./integrations/oauth"
import {
  type ProvisionConceptSpec,
  type ProvisionedConcept,
  provisionConcept,
  upsertRecordVersionByExternalId,
} from "./integrations/records"
import { IntegrationRefused } from "./integrations/refused"
import {
  applyRemote,
  applyRemoteDeletion,
  bindingsForConnection,
  ensureBinding,
  inScope,
  isLive,
  receiveWebhook,
  registerConnector,
  syncConnection,
} from "./integrations/sync"
import { systemScope } from "./runtime"
import { oauthRejected, webhookRejected } from "./securityLog"
import { resolveOrg } from "./session"

// Token crypto now lives in the shared integrations helper; re-export it so
// existing importers (and tests) keep resolving these from "./google".
export { decryptToken, encryptToken } from "./integrations/crypto"

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
const GOOGLE_API = "https://www.googleapis.com"

// Scopes come from the capability registry (integrations/capabilities.ts), never
// a fixed list: connect requests only the capabilities the org enabled, and the
// default is calendar alone. Gmail read/metadata/send are opt-in per org.
export { GOOGLE_SCOPES }

type GoogleFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>
let googleFetch: GoogleFetch = fetch

export const setGoogleFetchForTest = (next: GoogleFetch) => {
  googleFetch = next
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

/**
 * Gmail is disabled (see `GMAIL_CAPABILITIES_DISABLED`). 410, not 403: a caller can
 * tell "this will not work on this server" from "you lack a scope".
 */
const gmailDisabled = () => json({ error: "GMAIL_DISABLED" }, 410)

/** Both hosts the Gmail API answers on. */
const GMAIL_API_PREFIXES = [`${GOOGLE_API}/gmail/`, "https://gmail.googleapis.com/"]

const config = () => ({
  clientId: process.env.GOOGLE_CLIENT_ID ?? "",
  clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  redirectUri:
    process.env.GOOGLE_REDIRECT_URI ??
    `${process.env.BETTER_AUTH_URL ?? "http://localhost:3100"}/api/integrations/google/callback`,
  webhookBaseUrl: process.env.GOOGLE_WEBHOOK_BASE_URL ?? "",
  pubsubTopic: process.env.GOOGLE_PUBSUB_TOPIC ?? "",
  pubsubVerificationToken: process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN ?? "",
})

const requireConfig = () => {
  const c = config()
  if (!c.clientId || !c.clientSecret) {
    throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required")
  }
  return c
}

/** `Authorization: Bearer <token>`, if present. Pub/Sub can be configured to send
 *  the verification token as a bearer instead of a query param; both are accepted
 *  (the header form keeps the secret out of access logs — see the Clay callback). */
const bearerToken = (req: Request): string | null => {
  const raw = req.headers.get("authorization") ?? ""
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return m ? m[1]!.trim() : null
}

const hasGoogleCapability = (scopeText: string | null | undefined, id: string) =>
  hasCapability(GOOGLE_CAPABILITIES, scopeText, id)

/**
 * The scopes to request: the org's enabled capabilities. A `capability` query
 * param can only NARROW that set (request fewer scopes); it can never add one the
 * org has not enabled, so a crafted connect URL can't widen the consent.
 */
/** The scopes to ask for: the requested capabilities among the enabled ones
 *  (none requested = every enabled one). */
const scopesForCapabilities = (requested: readonly string[], enabled: readonly string[]) => {
  const ids =
    requested.length > 0
      ? enabled.filter((id) => expandCapabilities(GOOGLE_CAPABILITIES, requested).includes(id))
      : enabled
  return scopesFor(GOOGLE_CAPABILITIES, ids)
}

/** Write one row to this connector's audit log. */
const audit = (input: AuditEntry) => writeAuditLog(googleAuditLog, input)

export async function googleRequest<T>(
  connectionId: string,
  url: string,
  init: RequestInit = {},
  attempt = 0,
): Promise<T> {
  // The one transport every Google request passes through, so no caller can reach
  // the Gmail API while Gmail is disabled, whatever its own checks say. Before the
  // token lookup, so a refused call does not even refresh a token.
  if (!gmailEnabled() && GMAIL_API_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    throw Object.assign(new Error("GMAIL_DISABLED"), { status: 410 })
  }
  const accessToken = await accessTokenFor(connectionId)
  const headers = new Headers(init.headers)
  headers.set("authorization", `Bearer ${accessToken}`)
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json")
  const res = await googleFetch(url, { ...init, headers })
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    await sleepBeforeRetry(res, attempt)
    return googleRequest<T>(connectionId, url, init, attempt + 1)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    const err = new Error(`Google API ${res.status}: ${detail}`)
    ;(err as Error & { status?: number }).status = res.status
    throw err
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

async function refreshAccessToken(row: typeof googleConnection.$inferSelect): Promise<string> {
  const refreshToken = decryptToken(row.refreshToken)
  if (!refreshToken) throw new Error("Google connection has no refresh token")
  const c = requireConfig()
  const body = new URLSearchParams({
    client_id: c.clientId,
    client_secret: c.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  })
  const res = await googleFetch(GOOGLE_TOKEN_URL, { method: "POST", body })
  const data = (await res.json().catch(() => null)) as {
    access_token?: string
    expires_in?: number
    error?: string
  } | null
  if (!res.ok || !data?.access_token) {
    if (data?.error === "invalid_grant") {
      await db
        .update(googleConnection)
        .set({ status: "revoked", lastError: "invalid_grant" })
        .where(eq(googleConnection.id, row.id))
    }
    throw new Error(data?.error ?? `Google refresh failed: ${res.status}`)
  }
  const expiresAt = new Date(Date.now() + (data.expires_in ?? 3600) * 1000)
  await db
    .update(googleConnection)
    .set({ accessToken: encryptToken(data.access_token), accessTokenExpiresAt: expiresAt })
    .where(eq(googleConnection.id, row.id))
  await audit({
    orgId: row.orgId,
    userId: row.userId,
    connectionId: row.id,
    action: "token.refresh",
  })
  return data.access_token
}

async function accessTokenFor(connectionId: string): Promise<string> {
  const [row] = await db
    .select()
    .from(googleConnection)
    .where(eq(googleConnection.id, connectionId))
    .limit(1)
  if (row?.status !== "connected") throw new Error("Google connection not connected")
  const expiresAt = row.accessTokenExpiresAt?.getTime() ?? 0
  if (!row.accessToken || expiresAt < Date.now() + 60_000) return refreshAccessToken(row)
  const token = decryptToken(row.accessToken)
  if (!token) return refreshAccessToken(row)
  return token
}

/**
 * Start the caller's own Google OAuth: returns the consent URL to open in a
 * browser signed in as the same user (the callback checks it is them).
 */
export async function startGoogleConnect(
  orgId: string,
  actor: string,
  input: { readonly returnTo?: string | null; readonly capabilities?: readonly string[] },
): Promise<{ url: string }> {
  const c = config()
  if (!c.clientId || !c.clientSecret)
    throw new IntegrationRefused(
      "NOT_CONFIGURED",
      409,
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set on the server",
    )
  const scopes = scopesForCapabilities(
    input.capabilities ?? [],
    await readEnabledCapabilitiesFor(orgId, "google"),
  )
  if (scopes.length === 0) throw new IntegrationRefused("NO_CAPABILITIES_ENABLED", 400)
  const state = randomUUID()
  await db.insert(googleOAuthState).values({
    state,
    orgId,
    userId: actor,
    scopes: scopes.join(" "),
    returnTo: input.returnTo || "/settings/integrations",
    expiresAt: new Date(Date.now() + 10 * 60_000),
  })
  const authUrl = new URL(GOOGLE_AUTH_URL)
  authUrl.searchParams.set("client_id", c.clientId)
  authUrl.searchParams.set("redirect_uri", c.redirectUri)
  authUrl.searchParams.set("response_type", "code")
  authUrl.searchParams.set("scope", scopes.join(" "))
  authUrl.searchParams.set("state", state)
  authUrl.searchParams.set("access_type", "offline")
  authUrl.searchParams.set("prompt", "consent")
  return { url: authUrl.toString() }
}

export async function handleGoogleCallback(req: Request) {
  const url = new URL(req.url)
  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  if (!code || !state) return json({ error: "BAD_OAUTH_CALLBACK" }, 400)
  const org = await resolveOrg(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  const [stored] = await db
    .select()
    .from(googleOAuthState)
    .where(eq(googleOAuthState.state, state))
    .limit(1)
  if (!stored || stored.expiresAt.getTime() < Date.now())
    return oauthRejected("google", req, org, "BAD_STATE", 400)
  if (stored.orgId !== org.orgId || stored.userId !== org.actor) {
    return oauthRejected("google", req, org, "STATE_SESSION_MISMATCH", 403)
  }
  await db.delete(googleOAuthState).where(eq(googleOAuthState.state, state))

  const c = requireConfig()
  const tokenRes = await googleFetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      code,
      client_id: c.clientId,
      client_secret: c.clientSecret,
      redirect_uri: c.redirectUri,
      grant_type: "authorization_code",
    }),
  })
  const token = (await tokenRes.json().catch(() => null)) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    scope?: string
    error?: string
  } | null
  if (!tokenRes.ok || !token?.access_token) {
    return json({ error: token?.error ?? "TOKEN_EXCHANGE_FAILED" }, 400)
  }
  const grantedScopes = token.scope ?? stored.scopes
  const expiresAt = new Date(Date.now() + (token.expires_in ?? 3600) * 1000)
  const [existing] = await db
    .select()
    .from(googleConnection)
    .where(and(eq(googleConnection.orgId, org.orgId), eq(googleConnection.userId, org.actor)))
    .limit(1)
  const values = {
    orgId: org.orgId,
    userId: org.actor,
    scopes: grantedScopes,
    accessToken: encryptToken(token.access_token),
    refreshToken: token.refresh_token ? encryptToken(token.refresh_token) : existing?.refreshToken,
    accessTokenExpiresAt: expiresAt,
    status: "connected",
    disconnectedAt: null,
    lastError: null,
  }
  const [connection] = existing
    ? await db
        .update(googleConnection)
        .set(values)
        .where(eq(googleConnection.id, existing.id))
        .returning()
    : await db.insert(googleConnection).values(values).returning()
  if (!connection) return json({ error: "CONNECTION_WRITE_FAILED" }, 500)
  await hydrateGoogleProfile(connection.id).catch(() => undefined)
  await audit({
    orgId: org.orgId,
    userId: org.actor,
    connectionId: connection.id,
    action: "connect",
    detail: { scopes: grantedScopes },
  })
  const settings = await readIntegrationSettings(org.orgId)
  // Creates the Calendar binding — off, so nothing imports until the member enables it.
  await syncGoogleConnection(connection.id).catch((error) =>
    audit({
      orgId: org.orgId,
      userId: org.actor,
      connectionId: connection.id,
      action: "sync.initial",
      status: "error",
      detail: { error: String(error) },
    }),
  )
  if (settings.googleWatchEnabled) {
    await renewWatches(connection.id).catch(() => undefined)
  }
  return redirect(safeReturnTo(stored.returnTo))
}

async function hydrateGoogleProfile(connectionId: string) {
  // The profile comes from the Gmail API, so there is nothing to hydrate while Gmail
  // is disabled. (A Calendar-only grant could not call it anyway.)
  if (!gmailEnabled()) return
  const profile = await googleRequest<{ emailAddress?: string; historyId?: string }>(
    connectionId,
    `${GOOGLE_API}/gmail/v1/users/me/profile`,
  )
  const [row] = await db
    .select()
    .from(googleConnection)
    .where(eq(googleConnection.id, connectionId))
    .limit(1)
  if (!row) return
  await db
    .update(googleConnection)
    .set({
      email: profile.emailAddress ?? row.email,
      googleAccountId: profile.emailAddress ?? null,
    })
    .where(eq(googleConnection.id, connectionId))
  await db
    .insert(googleGmailSync)
    .values({ connectionId, historyId: profile.historyId ?? null })
    .onConflictDoUpdate({
      target: googleGmailSync.connectionId,
      set: { historyId: profile.historyId ?? null },
    })
}

/** The caller's own Google connection: drops its tokens and calendar watch. */
export async function disconnectGoogle(orgId: string, actor: string): Promise<void> {
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(and(eq(googleConnection.orgId, orgId), eq(googleConnection.userId, actor)))
    .limit(1)
  if (!connection) return
  await stopCalendarWatch(connection.id).catch(() => undefined)
  await db
    .update(googleConnection)
    .set({
      status: "disconnected",
      accessToken: null,
      refreshToken: null,
      accessTokenExpiresAt: null,
      disconnectedAt: new Date(),
    })
    .where(eq(googleConnection.id, connection.id))
  await audit({ orgId, userId: actor, connectionId: connection.id, action: "disconnect" })
}

/** The caller's own Google connection. `configured` = the server has OAuth
 *  credentials; without them Connect can't start. */
export async function googleStatus(orgId: string, actor: string): Promise<GoogleStatus> {
  const c = config()
  const configured = Boolean(c.clientId && c.clientSecret)
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(and(eq(googleConnection.orgId, orgId), eq(googleConnection.userId, actor)))
    .limit(1)
  if (!connection)
    return {
      configured,
      connected: false,
      email: null,
      scopes: [],
      lastSyncAt: null,
      lastError: null,
      calendarWatchExpiresAt: null,
    }
  const [calendar] = await db
    .select()
    .from(googleCalendarSync)
    .where(eq(googleCalendarSync.connectionId, connection.id))
    .limit(1)
  // Calendar health lives on its sync binding; the connection row's own fields
  // cover token refresh failures and the (disabled) Gmail sync.
  const [binding] = await bindingsForConnection(googleCalendarConnector.id, connection.id)
  const lastSyncAt = binding?.lastSyncAt ?? connection.lastSyncAt
  return {
    configured,
    connected: connection.status === "connected",
    email: connection.email,
    scopes: splitGrantedScopes(connection.scopes),
    lastSyncAt: lastSyncAt?.toISOString() ?? null,
    lastError: connection.lastError ?? binding?.lastError ?? null,
    calendarWatchExpiresAt: calendar?.watchExpiresAt?.toISOString() ?? null,
  }
}

export async function syncGoogleConnection(connectionId: string) {
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(eq(googleConnection.id, connectionId))
    .limit(1)
  if (connection?.status !== "connected") return
  // Calendar is queued onto the generic sync (durable, retried, resumable).
  const calendar = await googleCalendarConnector.connection(connection.id)
  if (calendar) await syncConnection(googleCalendarConnector, calendar)
  if (hasGoogleCapability(connection.scopes, "gmail.metadata")) {
    await syncGmail(connection.id)
    await db
      .update(googleConnection)
      .set({ lastSyncAt: new Date(), lastError: null })
      .where(eq(googleConnection.id, connection.id))
  }
}

type CalendarEvent = {
  id: string
  etag?: string
  status?: string
  summary?: string
  description?: string
  location?: string
  htmlLink?: string
  updated?: string
  start?: { dateTime?: string; date?: string }
  end?: { dateTime?: string; date?: string }
  attendees?: unknown[]
}

/**
 * The org-local concept synced Calendar events mirror into, so the generic
 * Calendar/List widgets render them. Typed columns only — never the raw payload
 * or attendee PII. `externalId` (= Google event id) is the sync's external-id
 * field; field display names are decorative (everything keys off field ids).
 */
const EVENT_CONCEPT: ProvisionConceptSpec = {
  name: "Google - Calendar Event",
  pluralName: "Google - Calendar Events",
  description: "Events synced from Google Calendar.",
  icon: "lucide:CalendarDays",
  color: "#0ea5e9",
  managedBy: "google.calendar",
  titleFieldKey: "title",
  fields: [
    { key: "externalId", name: "Event ID", kind: "text", config: { unique: true }, icon: "🔖" },
    { key: "title", name: "Title", kind: "text" },
    { key: "startsAt", name: "Starts", kind: "date", icon: "📅" },
    { key: "endsAt", name: "Ends", kind: "date" },
    { key: "location", name: "Location", kind: "text", icon: "📍" },
  ],
}

const googleScopeOf = (conn: typeof googleConnection.$inferSelect): OrgScope =>
  // A connector sync runs on no session at all — engine privilege, not a member.
  //
  // DELIBERATELY still exempt, unlike automations (which became scoped actors —
  // see `actorScope`). The actor here is `conn.userId`, the id of the PERSON who
  // connected the integration, so resolving a policy from it would make the sync
  // inherit that member's access: a connector set up by a member would silently stop
  // mirroring anything they cannot see. Scoping connectors properly needs a distinct
  // connector identity (e.g. `system:connector:<kind>`), which rewrites `events.actor`
  // for every synced row and so changes the activity feed and the one-hop automation
  // guard. That is its own change, not a rider on this one.
  systemScope(conn.orgId, conn.userId, googleCalendarConnector.id)

/** A Google event → the generic shape. Google omits empty fields, and an event
 *  resource is always complete, so an absent value means "cleared" (null). */
const eventToExternal = (event: CalendarEvent): ExternalRecord => ({
  externalId: event.id,
  updatedAt: event.updated ? new Date(event.updated) : null,
  values: {
    externalId: event.id,
    title: event.summary || null,
    startsAt: event.start?.dateTime ?? event.start?.date ?? null,
    endsAt: event.end?.dateTime ?? event.end?.date ?? null,
    location: event.location || null,
  },
})

type GoogleConn = typeof googleConnection.$inferSelect

const CALENDAR_ID = "primary"
/** How far back a windowed (full / token-expired) listing reaches. */
const CALENDAR_BACKFILL_MS = 365 * 24 * 60 * 60 * 1000

/** Within-run page state. `windowed` = listing by `timeMin` instead of the
 *  syncToken (a full run, or the token expired mid-flight). */
type EventsPage = { readonly pageToken: string; readonly windowed: boolean }

const calendarSyncable = (row: GoogleConn) =>
  row.status === "connected" && hasGoogleCapability(row.scopes, "calendar")

const listEvents = (
  conn: GoogleConn,
  opts: { readonly syncToken: string | null; readonly pageToken: string | null },
) => {
  const u = new URL(`${GOOGLE_API}/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`)
  u.searchParams.set("singleEvents", "true")
  u.searchParams.set("showDeleted", "true")
  u.searchParams.set("maxResults", "250")
  if (opts.syncToken) u.searchParams.set("syncToken", opts.syncToken)
  else u.searchParams.set("timeMin", new Date(Date.now() - CALENDAR_BACKFILL_MS).toISOString())
  if (opts.pageToken) u.searchParams.set("pageToken", opts.pageToken)
  return googleRequest<{
    items?: CalendarEvent[]
    nextPageToken?: string
    nextSyncToken?: string
  }>(conn.id, u.toString())
}

/**
 * Google Calendar (primary calendar) → the "Google - Calendar Event" concept.
 * Per member: every member connects their own calendar; a meeting several of
 * them attend is one record, held by each of their bindings.
 *
 * Deletions come from the feed (`showDeleted` → `status: "cancelled"`), so a
 * full run may be windowed to the last year without archiving older events.
 * Push notifications carry no event id — they queue an incremental pull.
 */
export const googleCalendarConnector: Connector<GoogleConn> = {
  id: "google.calendar",
  label: "Google Calendar",
  connection: async (id) => {
    const [row] = await db.select().from(googleConnection).where(eq(googleConnection.id, id))
    return row && calendarSyncable(row) ? row : null
  },
  activeConnections: async () => {
    const rows = await db
      .select()
      .from(googleConnection)
      .where(eq(googleConnection.status, "connected"))
    return rows.filter(calendarSyncable)
  },
  ref: (conn) => ({ id: conn.id, orgId: conn.orgId, userId: conn.userId }),
  sync: {
    // The syncToken feed is authoritative; a periodic re-list only re-anchors it.
    fullEveryMs: 7 * 24 * 60 * 60 * 1000,
    objects: [
      {
        type: "event",
        concept: EVENT_CONCEPT,
        externalIdKey: "externalId",
        deletions: "feed",
        pull: async (conn, { since, page }) => {
          const state = page as EventsPage | null
          let windowed = state?.windowed ?? typeof since !== "string"
          const tokenFor = () => (windowed ? null : (since as string))
          let data: Awaited<ReturnType<typeof listEvents>>
          try {
            data = await listEvents(conn, {
              syncToken: tokenFor(),
              pageToken: state?.pageToken ?? null,
            })
          } catch (e) {
            // 410 = the syncToken expired: re-list the window from the top.
            // Re-applying what this run already applied is a no-op.
            if (statusOf(e) !== 410 || windowed) throw e
            windowed = true
            data = await listEvents(conn, { syncToken: null, pageToken: null })
          }
          const items = (data.items ?? []).filter((e) => e?.id)
          return {
            records: items.filter((e) => e.status !== "cancelled").map(eventToExternal),
            deletedIds: items.filter((e) => e.status === "cancelled").map((e) => e.id),
            nextPage: data.nextPageToken
              ? ({ pageToken: data.nextPageToken, windowed } satisfies EventsPage)
              : null,
            nextSince: data.nextSyncToken ?? (windowed ? null : since),
          }
        },
        fetchOne: async (conn, externalId) => {
          try {
            const event = await googleRequest<CalendarEvent>(
              conn.id,
              `${GOOGLE_API}/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events/${encodeURIComponent(externalId)}`,
            )
            return event?.id && event.status !== "cancelled" ? eventToExternal(event) : null
          } catch (e) {
            const status = statusOf(e)
            if (status === 404 || status === 410) return null
            throw e
          }
        },
      },
    ],
  },
  webhook: {
    /**
     * Calendar push (Google → us): headers only, no body, no event id. The
     * per-channel token we registered with the watch is the authenticator.
     */
    receive: async (req) => {
      const channelId = req.headers.get("x-goog-channel-id")
      const channelToken = req.headers.get("x-goog-channel-token")
      const messageNumber = req.headers.get("x-goog-message-number")
      const state = req.headers.get("x-goog-resource-state")
      if (!channelId || !messageNumber)
        return webhookRejected("google", req, "BAD_CALENDAR_PUSH", 400)
      const [sync] = await db
        .select()
        .from(googleCalendarSync)
        .where(eq(googleCalendarSync.watchChannelId, channelId))
        .limit(1)
      if (!sync?.watchToken || !channelToken || !secretMatches(channelToken, sync.watchToken))
        return webhookRejected("google", req, "BAD_CHANNEL", 403)
      // "sync" is the handshake right after the watch is created — nothing changed.
      if (state === "sync") return json({ ok: true })
      const conn = await googleCalendarConnector.connection(sync.connectionId)
      // Disconnected / sync off: 200 so Google keeps the channel; nothing to do.
      if (!conn) return json({ ok: true })
      return {
        conn,
        dedupeKey: `calendar:${channelId}:${messageNumber}`,
        changes: [{ objectType: "event" }],
        summary: { state },
      }
    },
  },
}

registerConnector(googleCalendarConnector)

export const handleCalendarPush = (req: Request) => receiveWebhook(googleCalendarConnector, req)

/** Mirror an event a write-back just returned, without waiting for the push. */
const mirrorEvent = async (connectionId: string, event: CalendarEvent) => {
  const conn = await googleCalendarConnector.connection(connectionId)
  if (!conn || !event?.id) return
  const object = googleCalendarConnector.sync!.objects[0]!
  const binding = await ensureBinding(googleCalendarConnector, conn, object)
  // Off, or left out of its Records: the sync isn't ours to update.
  if (!isLive(binding) || !(await inScope(binding, [event.id])).has(event.id)) return
  const ref = googleCalendarConnector.ref(conn)
  if (event.status === "cancelled") await applyRemoteDeletion(binding, ref, event.id)
  else await applyRemote(binding, ref, eventToExternal(event))
}

type GmailMessage = {
  id: string
  threadId: string
  historyId?: string
  labelIds?: string[]
  snippet?: string
  internalDate?: string
  payload?: {
    headers?: Array<{ name: string; value: string }>
    body?: { data?: string }
    parts?: unknown[]
  }
}

const header = (msg: GmailMessage, name: string) =>
  msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null

/**
 * The org-local concept synced Gmail threads mirror into, so the generic
 * List/Calendar widgets render them. METADATA ONLY — subject, sender, and last-
 * message time; never message bodies or snippets (PII minimization). `externalId`
 * (= Gmail thread id) is the unique upsert key; field names are decorative.
 */
const EMAIL_CONCEPT: ProvisionConceptSpec = {
  name: "Google - Email",
  pluralName: "Google - Emails",
  description: "Email threads synced from Gmail (metadata only).",
  icon: "lucide:Mail",
  color: "#ef4444",
  managedBy: "google.gmail",
  titleFieldKey: "subject",
  fields: [
    { key: "externalId", name: "Thread ID", kind: "text", config: { unique: true }, icon: "🔖" },
    { key: "subject", name: "Subject", kind: "text" },
    { key: "from", name: "From", kind: "text", icon: "👤" },
    { key: "lastMessageAt", name: "Last message", kind: "date", icon: "📅" },
  ],
}

/** Ensure the org's Email concept exists; reuse the ids on the connection's gmail
 *  columns when present, else provision once and persist them back. */
async function ensureEmailConcept(
  conn: typeof googleConnection.$inferSelect,
): Promise<ProvisionedConcept> {
  if (conn.gmailConceptId && conn.gmailFieldMap && Object.keys(conn.gmailFieldMap).length > 0) {
    return { conceptId: conn.gmailConceptId, fieldMap: conn.gmailFieldMap }
  }
  const provisioned = await provisionConcept(googleScopeOf(conn), EMAIL_CONCEPT)
  await db
    .update(googleConnection)
    .set({ gmailConceptId: provisioned.conceptId, gmailFieldMap: provisioned.fieldMap })
    .where(eq(googleConnection.id, conn.id))
  return provisioned
}

/** One synced Gmail thread's metadata row (from `google_gmail_thread`). */
type GmailThreadRow = {
  thread_id: string
  subject: string | null
  from_email: string | null
  last_message_at: Date | null
}

/** Map a thread's metadata to a record version patch keyed by field id — subject,
 *  sender, and last-message time only; never bodies or snippets. */
const emailFieldsFor = (
  t: GmailThreadRow,
  fieldMap: Record<string, string>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  const set = (key: string, value: unknown) => {
    const id = fieldMap[key]
    if (id && value !== undefined && value !== null && value !== "") out[id] = value
  }
  set("externalId", t.thread_id)
  set("subject", t.subject)
  set("from", t.from_email)
  set("lastMessageAt", t.last_message_at ? t.last_message_at.toISOString() : null)
  return out
}

/** Mirror this connection's already-synced Gmail threads into the org's Email
 *  concept (idempotent, keyed by thread id). Reads stored thread metadata only —
 *  never re-fetches or stores message bodies. */
async function mirrorGmailThreads(conn: typeof googleConnection.$inferSelect) {
  const emailConcept = await ensureEmailConcept(conn)
  const externalFieldId = emailConcept.fieldMap.externalId
  if (!externalFieldId) return
  const rows = await pool.query<GmailThreadRow>(
    `SELECT thread_id, subject, from_email, last_message_at
       FROM google_gmail_thread
      WHERE connection_id = $1 AND deleted_at IS NULL`,
    [conn.id],
  )
  for (const t of rows.rows) {
    if (!t.thread_id) continue
    await upsertRecordVersionByExternalId(googleScopeOf(conn), {
      conceptId: emailConcept.conceptId,
      externalFieldId,
      externalValue: t.thread_id,
      fields: emailFieldsFor(t, emailConcept.fieldMap),
    })
  }
}

async function syncGmail(connectionId: string) {
  if (!gmailEnabled()) return
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(eq(googleConnection.id, connectionId))
    .limit(1)
  if (!connection) return
  const [sync] = await db
    .select()
    .from(googleGmailSync)
    .where(eq(googleGmailSync.connectionId, connectionId))
    .limit(1)
  // Only go incremental once a full backfill has actually run. `historyId` alone
  // isn't enough: `hydrateGoogleProfile` seeds it at connect time, so without the
  // `lastFullSyncAt` guard the first sync would take the history path from "now"
  // and pull zero messages — leaving the inbox empty until something changes.
  if (sync?.historyId && sync.lastFullSyncAt) {
    try {
      await syncGmailHistory(connection, sync.historyId)
      await mirrorGmailThreads(connection)
      return
    } catch (error) {
      if ((error as Error & { status?: number }).status !== 404) throw error
    }
  }
  await fullSyncGmail(connection)
  await mirrorGmailThreads(connection)
}

async function fullSyncGmail(connection: typeof googleConnection.$inferSelect) {
  // The `q` (search) param requires read scope — with gmail.metadata alone Gmail
  // returns 403 "Metadata scope does not support 'q' parameter". So date-filter
  // (newer_than:90d) only when we have readonly; otherwise list the most-recent
  // messages unfiltered and cap the backfill (no server-side date filter).
  const canSearch = hasGoogleCapability(connection.scopes, "gmail.read")
  const MAX_BACKFILL = 500
  let pageToken: string | undefined
  let newestHistoryId: string | null = null
  let fetched = 0
  do {
    const u = new URL(`${GOOGLE_API}/gmail/v1/users/me/messages`)
    u.searchParams.set("maxResults", "50")
    if (canSearch) u.searchParams.set("q", "newer_than:90d")
    if (pageToken) u.searchParams.set("pageToken", pageToken)
    const page = await googleRequest<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(
      connection.id,
      u.toString(),
    )
    for (const record of page.messages ?? []) {
      const msg = await fetchGmailMessage(connection.id, record.id, "metadata")
      newestHistoryId = newestHistoryId ?? msg.historyId ?? null
      await upsertGmailMessage(connection, msg)
      fetched++
    }
    pageToken = page.nextPageToken
    if (!canSearch && fetched >= MAX_BACKFILL) break
  } while (pageToken)
  await db
    .insert(googleGmailSync)
    .values({
      connectionId: connection.id,
      historyId: newestHistoryId,
      lastFullSyncAt: new Date(),
      lastSyncedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: googleGmailSync.connectionId,
      set: {
        historyId: newestHistoryId,
        lastFullSyncAt: new Date(),
        lastSyncedAt: new Date(),
        lastError: null,
      },
    })
  await audit({
    orgId: connection.orgId,
    userId: connection.userId,
    connectionId: connection.id,
    action: "gmail.sync.full",
  })
}

async function syncGmailHistory(
  connection: typeof googleConnection.$inferSelect,
  startHistoryId: string,
) {
  let pageToken: string | undefined
  let newestHistoryId = startHistoryId
  do {
    const u = new URL(`${GOOGLE_API}/gmail/v1/users/me/history`)
    u.searchParams.set("startHistoryId", startHistoryId)
    u.searchParams.set("historyTypes", "messageAdded")
    u.searchParams.append("historyTypes", "labelAdded")
    u.searchParams.append("historyTypes", "labelRemoved")
    if (pageToken) u.searchParams.set("pageToken", pageToken)
    const page = await googleRequest<{
      historyId?: string
      history?: Array<{
        messages?: Array<{ id: string }>
        messagesAdded?: Array<{ message: { id: string } }>
        labelsAdded?: Array<{ message: { id: string } }>
        labelsRemoved?: Array<{ message: { id: string } }>
      }>
      nextPageToken?: string
    }>(connection.id, u.toString())
    newestHistoryId = page.historyId ?? newestHistoryId
    const ids = new Set<string>()
    for (const h of page.history ?? []) {
      for (const m of h.messages ?? []) ids.add(m.id)
      for (const m of h.messagesAdded ?? []) ids.add(m.message.id)
      for (const m of h.labelsAdded ?? []) ids.add(m.message.id)
      for (const m of h.labelsRemoved ?? []) ids.add(m.message.id)
    }
    for (const id of ids) {
      const msg = await fetchGmailMessage(connection.id, id, "metadata").catch((error) => {
        if ((error as Error & { status?: number }).status === 404) return null
        throw error
      })
      if (msg) await upsertGmailMessage(connection, msg)
    }
    pageToken = page.nextPageToken
  } while (pageToken)
  await db
    .insert(googleGmailSync)
    .values({ connectionId: connection.id, historyId: newestHistoryId, lastSyncedAt: new Date() })
    .onConflictDoUpdate({
      target: googleGmailSync.connectionId,
      set: { historyId: newestHistoryId, lastSyncedAt: new Date(), lastError: null },
    })
  await audit({
    orgId: connection.orgId,
    userId: connection.userId,
    connectionId: connection.id,
    action: "gmail.sync.incremental",
  })
}

async function fetchGmailMessage(connectionId: string, id: string, format: "metadata" | "full") {
  const u = new URL(`${GOOGLE_API}/gmail/v1/users/me/messages/${encodeURIComponent(id)}`)
  u.searchParams.set("format", format)
  if (format === "metadata") {
    for (const h of ["From", "To", "Subject", "Date"]) u.searchParams.append("metadataHeaders", h)
  }
  return googleRequest<GmailMessage>(connectionId, u.toString())
}

/**
 * NOTE (Gmail is disabled — see GMAIL_CAPABILITIES_DISABLED): "metadata only" holds
 * for the Email RECORDS this feeds, not for these tables. The message and thread rows
 * keep `snippet` (a body excerpt), `payload` and `raw` (the whole API response), and,
 * once a thread is opened, `body_text` / `body_html`, which then also sit inside
 * `raw` / `payload`. Fix that before re-enabling.
 */
async function upsertGmailMessage(
  connection: typeof googleConnection.$inferSelect,
  msg: GmailMessage,
  includeBody = false,
) {
  const sentAt = msg.internalDate ? new Date(Number(msg.internalDate)) : null
  const subject = header(msg, "Subject")
  const fromEmail = header(msg, "From")
  const toEmail = header(msg, "To")
  const bodyText = includeBody ? extractBody(msg, "text/plain") : null
  const bodyHtml = includeBody ? extractBody(msg, "text/html") : null
  await db
    .insert(googleGmailMessage)
    .values({
      connectionId: connection.id,
      orgId: connection.orgId,
      userId: connection.userId,
      messageId: msg.id,
      threadId: msg.threadId,
      historyId: msg.historyId ?? null,
      subject,
      fromEmail,
      toEmail,
      sentAt,
      snippet: msg.snippet ?? null,
      labelIds: msg.labelIds ?? [],
      payload: msg.payload ?? {},
      bodyText,
      bodyHtml,
      raw: msg,
      syncedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [googleGmailMessage.connectionId, googleGmailMessage.messageId],
      set: {
        historyId: msg.historyId ?? null,
        subject,
        fromEmail,
        toEmail,
        sentAt,
        snippet: msg.snippet ?? null,
        labelIds: msg.labelIds ?? [],
        payload: msg.payload ?? {},
        bodyText,
        bodyHtml,
        raw: msg,
        syncedAt: new Date(),
      },
    })
  await db
    .insert(googleGmailThread)
    .values({
      connectionId: connection.id,
      orgId: connection.orgId,
      userId: connection.userId,
      threadId: msg.threadId,
      historyId: msg.historyId ?? null,
      subject,
      snippet: msg.snippet ?? null,
      fromEmail,
      lastMessageAt: sentAt,
      labelIds: msg.labelIds ?? [],
      raw: msg,
      syncedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [googleGmailThread.connectionId, googleGmailThread.threadId],
      set: {
        historyId: msg.historyId ?? null,
        subject,
        snippet: msg.snippet ?? null,
        fromEmail,
        lastMessageAt: sentAt,
        labelIds: msg.labelIds ?? [],
        raw: msg,
        syncedAt: new Date(),
      },
    })
}

function extractBody(msg: GmailMessage, mimeType: string): string | null {
  const stack = [msg.payload, ...(((msg.payload?.parts as GmailMessage["payload"][]) ?? []) as [])]
  for (const part of stack) {
    if (!part) continue
    const p = part as GmailMessage["payload"] & { mimeType?: string; parts?: unknown[] }
    if (p.mimeType === mimeType && p.body?.data) {
      return Buffer.from(p.body.data, "base64url").toString("utf8")
    }
    if (Array.isArray(p.parts)) stack.push(...(p.parts as GmailMessage["payload"][]))
  }
  return null
}

export async function listGoogleThreads(req: Request) {
  const org = await resolveOrg(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  if (!gmailEnabled()) return gmailDisabled()
  const rows = await pool.query(
    `SELECT t.thread_id AS id, t.subject, t.snippet, t.from_email, t.last_message_at, t.label_ids
       FROM google_gmail_thread t
       JOIN google_connection c ON c.id = t.connection_id
      WHERE c.org_id = $1 AND c.user_id = $2 AND c.status = 'connected' AND t.deleted_at IS NULL
      ORDER BY t.last_message_at DESC NULLS LAST
      LIMIT 100`,
    [org.orgId, org.actor],
  )
  return json({ threads: rows.rows })
}

export async function getGoogleThread(req: Request, threadId: string) {
  const org = await resolveOrg(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  if (!gmailEnabled()) return gmailDisabled()
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(and(eq(googleConnection.orgId, org.orgId), eq(googleConnection.userId, org.actor)))
    .limit(1)
  if (!connection) return json({ error: "NO_GOOGLE_CONNECTION" }, 404)
  if (!hasGoogleCapability(connection.scopes, "gmail.read")) {
    return json({ error: "GMAIL_READ_SCOPE_REQUIRED" }, 403)
  }
  const messages = await pool.query<{ message_id: string }>(
    `SELECT message_id FROM google_gmail_message
      WHERE connection_id = $1 AND thread_id = $2 AND deleted_at IS NULL
      ORDER BY sent_at ASC NULLS LAST`,
    [connection.id, threadId],
  )
  for (const row of messages.rows) {
    const msg = await fetchGmailMessage(connection.id, row.message_id, "full")
    await upsertGmailMessage(connection, msg, true)
  }
  const rows = await pool.query(
    `SELECT message_id AS id, subject, from_email, to_email, sent_at, snippet, body_text, body_html, label_ids
       FROM google_gmail_message
      WHERE connection_id = $1 AND thread_id = $2 AND deleted_at IS NULL
      ORDER BY sent_at ASC NULLS LAST`,
    [connection.id, threadId],
  )
  return json({ messages: rows.rows })
}

export async function sendGoogleMail(req: Request) {
  const org = await resolveOrg(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  if (!gmailEnabled()) return gmailDisabled()
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(and(eq(googleConnection.orgId, org.orgId), eq(googleConnection.userId, org.actor)))
    .limit(1)
  if (!connection) return json({ error: "NO_GOOGLE_CONNECTION" }, 404)
  if (!hasGoogleCapability(connection.scopes, "gmail.send")) {
    return json({ error: "GMAIL_SEND_SCOPE_REQUIRED" }, 403)
  }
  const body = (await req.json().catch(() => null)) as {
    to?: string
    subject?: string
    text?: string
    threadId?: string
  } | null
  if (!body?.to || !body.subject || !body.text) return json({ error: "INVALID_MAIL" }, 400)
  const raw = Buffer.from(
    [
      `To: ${body.to}`,
      `Subject: ${body.subject}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body.text,
    ].join("\r\n"),
  ).toString("base64url")
  const sent = await googleRequest<{ id: string; threadId?: string }>(
    connection.id,
    `${GOOGLE_API}/gmail/v1/users/me/messages/send`,
    {
      method: "POST",
      body: JSON.stringify({ raw, threadId: body.threadId }),
    },
  )
  await audit({
    orgId: org.orgId,
    userId: org.actor,
    connectionId: connection.id,
    action: "gmail.send",
    subjectKind: "gmail_message",
    subjectId: sent.id,
  })
  await syncGmail(connection.id).catch(() => undefined)
  return json({ id: sent.id, threadId: sent.threadId ?? body.threadId ?? null })
}

export async function upsertGoogleCalendarEvent(req: Request, eventId?: string) {
  const org = await resolveOrg(req)
  if (!org.ok) return json({ error: org.code }, org.status)
  const [connection] = await db
    .select()
    .from(googleConnection)
    .where(and(eq(googleConnection.orgId, org.orgId), eq(googleConnection.userId, org.actor)))
    .limit(1)
  if (!connection) return json({ error: "NO_GOOGLE_CONNECTION" }, 404)
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return json({ error: "INVALID_EVENT" }, 400)
  const url = eventId
    ? `${GOOGLE_API}/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`
    : `${GOOGLE_API}/calendar/v3/calendars/primary/events`
  const event = await googleRequest<CalendarEvent>(connection.id, url, {
    method: eventId ? "PATCH" : "POST",
    body: JSON.stringify(body),
  })
  await mirrorEvent(connection.id, event)
  await audit({
    orgId: org.orgId,
    userId: org.actor,
    connectionId: connection.id,
    action: eventId ? "calendar.update" : "calendar.create",
    subjectKind: "calendar_event",
    subjectId: event.id,
  })
  return json({ id: event.id })
}

/**
 * Gmail push receiver (Google Pub/Sub → us). Pub/Sub POSTs carry no signature, so
 * the shared `GOOGLE_PUBSUB_VERIFICATION_TOKEN` is the ONLY authenticator: it is
 * appended to the push endpoint URL registered in Pub/Sub (`?token=…`) and
 * compared timing-safely here.
 *
 * It used to be read into `config()` and never checked, which left this endpoint
 * fully unauthenticated — any caller who knew (or guessed) a connected user's
 * address could force unbounded Gmail syncs for them. When the token is unset the
 * endpoint now refuses everything rather than falling open, because an
 * unauthenticated sync trigger is worse than a disabled one.
 */
export async function handleGmailPush(req: Request) {
  const expected = config().pubsubVerificationToken
  if (!expected) return json({ error: "PUSH_NOT_CONFIGURED" }, 503)
  const url = new URL(req.url)
  const provided = url.searchParams.get("token") ?? bearerToken(req)
  if (!provided || !secretMatches(provided, expected)) {
    return webhookRejected("google", req, "INVALID_TOKEN", 401)
  }
  // After the token check, so a forged call is still logged and rejected as before.
  // Nothing below runs while Gmail is disabled: no dedupe row, no sync. Delete the
  // Pub/Sub subscription; it will retry against this refusal until then.
  if (!gmailEnabled()) return gmailDisabled()
  const body = (await req.json().catch(() => null)) as {
    message?: { messageId?: string; data?: string }
  } | null
  const key = body?.message?.messageId ? `gmail:${body.message.messageId}` : null
  if (!key || !(await markNotification(key, "gmail"))) return json({ ok: true })
  const decoded = body?.message?.data
    ? JSON.parse(Buffer.from(body.message.data, "base64url").toString("utf8"))
    : null
  const email = decoded?.emailAddress
  if (typeof email !== "string") return json({ error: "BAD_GMAIL_PUSH" }, 400)
  const rows = await db.select().from(googleConnection).where(eq(googleConnection.email, email))
  // Per row: one address can be connected in several orgs.
  for (const row of rows) await syncGmail(row.id).catch(() => undefined)
  return json({ ok: true })
}

async function markNotification(key: string, kind: string) {
  try {
    await db.insert(googleNotification).values({
      key,
      kind,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    })
    return true
  } catch {
    return false
  }
}

export async function renewWatches(connectionId: string) {
  await renewCalendarWatch(connectionId)
  await renewGmailWatch(connectionId)
}

async function renewCalendarWatch(connectionId: string) {
  const c = config()
  if (!c.webhookBaseUrl) return
  const channelId = randomUUID()
  const token = randomUUID()
  const expiration = Date.now() + 6 * 24 * 60 * 60 * 1000
  const res = await googleRequest<{ id: string; resourceId?: string; expiration?: string }>(
    connectionId,
    `${GOOGLE_API}/calendar/v3/calendars/primary/events/watch`,
    {
      method: "POST",
      body: JSON.stringify({
        id: channelId,
        type: "web_hook",
        address: `${c.webhookBaseUrl}/api/integrations/google/calendar/push`,
        token,
        expiration,
      }),
    },
  )
  await db
    .insert(googleCalendarSync)
    .values({
      connectionId,
      calendarId: "primary",
      watchChannelId: res.id ?? channelId,
      watchResourceId: res.resourceId ?? null,
      watchToken: token,
      watchExpiresAt: res.expiration ? new Date(Number(res.expiration)) : new Date(expiration),
    })
    .onConflictDoUpdate({
      target: [googleCalendarSync.connectionId, googleCalendarSync.calendarId],
      set: {
        watchChannelId: res.id ?? channelId,
        watchResourceId: res.resourceId ?? null,
        watchToken: token,
        watchExpiresAt: res.expiration ? new Date(Number(res.expiration)) : new Date(expiration),
      },
    })
}

async function renewGmailWatch(connectionId: string) {
  if (!gmailEnabled()) return
  const c = config()
  if (!c.pubsubTopic) return
  const res = await googleRequest<{ historyId?: string; expiration?: string }>(
    connectionId,
    `${GOOGLE_API}/gmail/v1/users/me/watch`,
    {
      method: "POST",
      body: JSON.stringify({
        topicName: c.pubsubTopic,
        labelFilterBehavior: "include",
        labelIds: ["INBOX", "SENT"],
      }),
    },
  )
  await db
    .insert(googleGmailSync)
    .values({
      connectionId,
      historyId: res.historyId ?? null,
      watchExpiration: res.expiration ? new Date(Number(res.expiration)) : null,
    })
    .onConflictDoUpdate({
      target: googleGmailSync.connectionId,
      set: {
        historyId: res.historyId ?? null,
        watchExpiration: res.expiration ? new Date(Number(res.expiration)) : null,
      },
    })
}

async function stopCalendarWatch(connectionId: string) {
  const [sync] = await db
    .select()
    .from(googleCalendarSync)
    .where(eq(googleCalendarSync.connectionId, connectionId))
    .limit(1)
  if (!sync?.watchChannelId || !sync.watchResourceId) return
  await googleRequest(connectionId, `${GOOGLE_API}/calendar/v3/channels/stop`, {
    method: "POST",
    body: JSON.stringify({ id: sync.watchChannelId, resourceId: sync.watchResourceId }),
  })
}

/**
 * Hourly watch renewal.
 *
 * There is deliberately NO boot-time env gate any more. The old
 * `GOOGLE_WATCH_ENABLED !== "1"` check returned before `setInterval` was ever
 * scheduled, so on the deployments that never opted in — exactly the population
 * a per-org toggle exists for — no org could ever turn watches on. The env var
 * survives as the per-org DEFAULT (still opt-in, still `=== "1"`), so a
 * deployment that never set it renews exactly nothing; the cost is one indexed
 * query an hour that skips every row it finds.
 *
 * Filtering is in TS rather than the SQL because "row absent OR column true"
 * depends on which way the env default points — encoding that in a SQL string
 * would duplicate the polarity into the one place it's most likely to drift.
 */
export function startGoogleWatchRenewal() {
  const run = async () => {
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const rows = await pool.query<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM google_connection WHERE status = 'connected' AND id IN (
         SELECT connection_id FROM google_calendar_sync WHERE watch_expires_at IS NULL OR watch_expires_at < $1
         UNION
         SELECT connection_id FROM google_gmail_sync WHERE watch_expiration IS NULL OR watch_expiration < $1
       )`,
      [soon],
    )
    for (const row of rows.rows) {
      if (!(await readIntegrationSettings(row.org_id)).googleWatchEnabled) continue
      await renewWatches(row.id).catch(() => undefined)
    }
  }
  void run()
  setInterval(() => void run(), 60 * 60 * 1000).unref()
}
