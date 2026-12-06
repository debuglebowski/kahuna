import { randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  googleCalendarSync,
  googleConnection,
  googleGmailMessage,
  googleGmailSync,
  googleGmailThread,
  googleNotification,
  googleOAuthState,
  orgIntegrationSettings,
} from "#db"
import { auth } from "./auth"
import { db, pool } from "./db"
import {
  decryptToken,
  encryptToken,
  GOOGLE_SCOPES,
  getGoogleThread,
  googleCalendarConnector,
  googleRequest,
  googleStatus,
  handleCalendarPush,
  handleGmailPush,
  handleGoogleCallback,
  handleGoogleConnect,
  listGoogleThreads,
  renewWatches,
  sendGoogleMail,
  setGoogleFetchForTest,
  syncGoogleConnection,
} from "./google"
import { updateIntegrationSettings } from "./integrationSettings"
import { setBindingEnabled } from "./integrations/mapping"
import {
  applyRemoteDeletion,
  type Binding,
  bindingsForConnection,
  PULL_JOB,
  runPull,
} from "./integrations/sync"
import { enabledBinding } from "./integrations/testSupport"
import { createUserDirect } from "./provision"

const cookieHeader = (res: Response): string =>
  (res.headers.get("set-cookie") ?? "")
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")

const signUpAndOrg = async () => {
  const email = `u-${randomUUID()}@test.dev`
  const password = "password12345"
  const created = await createUserDirect({ email, password, name: "Tester" })
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
  const headers = new Headers({ cookie: cookieHeader(signIn) })
  const org = await auth.api.createOrganization({
    body: {
      name: `Org ${randomUUID().slice(0, 8)}`,
      slug: `org-${randomUUID().slice(0, 8)}`,
      userId: created.userId,
    },
  })
  if (!org) throw new Error("createOrganization returned null")
  await auth.api.setActiveOrganization({ body: { organizationId: org.id }, headers })
  const session = await auth.api.getSession({ headers })
  if (!session?.user) throw new Error("missing session")
  return { headers, orgId: org.id, userId: session.user.id }
}

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })

/** Queue the connection's sync, then run its pulls inline (no job worker in tests). */
const syncNow = async (connectionId: string) => {
  await syncGoogleConnection(connectionId)
  // Off until the member enables it — the way they would after setting it up.
  for (const b of await bindingsForConnection(googleCalendarConnector.id, connectionId))
    if (!b.enabled) await setBindingEnabled(b.orgId, b.id, true)
  const bindings = await bindingsForConnection(googleCalendarConnector.id, connectionId)
  for (const b of bindings) await runPull(b.id)
  return (await bindingsForConnection(googleCalendarConnector.id, connectionId))[0]
}

/** Live event records of a binding, keyed by field KEY (not field id), by event id. */
const eventStates = async (binding: Binding | undefined) => {
  if (!binding?.conceptId) return {}
  const r = await pool.query<{ state: Record<string, unknown> }>(
    `SELECT DISTINCT ON (v.record_id) v.state
       FROM record_versions v JOIN records rec ON rec.id = v.record_id
      WHERE v.concept_id = $1 AND v.archived_at IS NULL AND rec.archived_at IS NULL
      ORDER BY v.record_id, v.version_seq DESC`,
    [binding.conceptId],
  )
  const out: Record<string, Record<string, unknown>> = {}
  for (const { state } of r.rows) {
    const byKey = Object.fromEntries(
      Object.entries(binding.fieldMap).map(([key, id]) => [key, state[id] ?? null]),
    )
    out[String(byKey.externalId)] = byKey
  }
  return out
}

const calendarConnection = async (actor: { orgId: string; userId: string }) => {
  const [connection] = await db
    .insert(googleConnection)
    .values({
      orgId: actor.orgId,
      userId: actor.userId,
      scopes: GOOGLE_SCOPES.calendarEvents,
      accessToken: encryptToken("access"),
      accessTokenExpiresAt: new Date(Date.now() + 5 * 60_000),
    })
    .returning()
  if (!connection) throw new Error("missing connection")
  return connection
}

const gEvent = (id: string, summary: string, extra: Record<string, unknown> = {}) => ({
  id,
  summary,
  status: "confirmed",
  start: { dateTime: "2026-06-13T10:00:00Z" },
  end: { dateTime: "2026-06-13T11:00:00Z" },
  attendees: [{ email: "a@test.dev" }],
  updated: "2026-06-13T09:00:00Z",
  ...extra,
})

describe("Google integration", () => {
  const oldEnv = { ...process.env }

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "client"
    process.env.GOOGLE_CLIENT_SECRET = "secret"
    process.env.GOOGLE_REDIRECT_URI = "http://localhost/api/integrations/google/callback"
    process.env.INTEGRATION_ENCRYPTION_KEY =
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    process.env.GOOGLE_WATCH_ENABLED = "0"
  })

  afterEach(() => {
    setGoogleFetchForTest(fetch)
    process.env = { ...oldEnv }
  })

  it("exchanges an OAuth callback and stores encrypted tokens", async () => {
    const actor = await signUpAndOrg()
    await db.insert(googleOAuthState).values({
      state: "state-1",
      orgId: actor.orgId,
      userId: actor.userId,
      scopes: GOOGLE_SCOPES.calendarEvents,
      returnTo: "/settings/integrations",
      expiresAt: new Date(Date.now() + 60_000),
    })
    const urls: string[] = []
    setGoogleFetchForTest(async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes("oauth2.googleapis.com/token")) {
        return okJson({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3600,
          scope: GOOGLE_SCOPES.calendarEvents,
        })
      }
      return new Response("unexpected", { status: 500 })
    })

    const res = await handleGoogleCallback(
      new Request("http://localhost/api/integrations/google/callback?code=abc&state=state-1", {
        headers: actor.headers,
      }),
    )

    expect(res.status).toBe(302)
    const [connection] = await db
      .select()
      .from(googleConnection)
      .where(
        and(eq(googleConnection.orgId, actor.orgId), eq(googleConnection.userId, actor.userId)),
      )
      .limit(1)
    // The profile (and so the address) comes from the Gmail API, which is not called.
    expect(connection?.email).toBeNull()
    expect(urls.some((u) => u.includes("/gmail/"))).toBe(false)
    expect(connection?.accessToken).not.toBe("access-1")
    expect(decryptToken(connection?.accessToken)).toBe("access-1")
    expect(decryptToken(connection?.refreshToken)).toBe("refresh-1")
  })

  it("refreshes an expired token and syncs Calendar events", async () => {
    const actor = await signUpAndOrg()
    const [connection] = await db
      .insert(googleConnection)
      .values({
        orgId: actor.orgId,
        userId: actor.userId,
        scopes: GOOGLE_SCOPES.calendarEvents,
        accessToken: encryptToken("expired-access"),
        refreshToken: encryptToken("refresh-token"),
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
      })
      .returning()
    if (!connection) throw new Error("missing connection")

    const calls: string[] = []
    setGoogleFetchForTest(async (input) => {
      const url = String(input)
      calls.push(url)
      if (url.includes("oauth2.googleapis.com/token")) {
        return okJson({ access_token: "fresh-access", expires_in: 3600 })
      }
      if (url.includes("/calendar/v3/calendars/primary/events")) {
        return okJson({ items: [gEvent("event-1", "Planning")], nextSyncToken: "sync-1" })
      }
      return new Response("unexpected", { status: 500 })
    })

    const binding = await syncNow(connection.id)

    const [updated] = await db
      .select()
      .from(googleConnection)
      .where(eq(googleConnection.id, connection.id))
      .limit(1)
    expect(decryptToken(updated?.accessToken)).toBe("fresh-access")
    expect(calls.some((u) => u.includes("oauth2.googleapis.com/token"))).toBe(true)
    expect((await eventStates(binding))["event-1"]?.title).toBe("Planning")
    expect(binding?.cursor?.since).toBe("sync-1")
  })

  it("mirrors Calendar events into an Event concept; the feed carries edits and cancellations", async () => {
    const actor = await signUpAndOrg()
    const connection = await calendarConnection(actor)

    const seen: URL[] = []
    let page: { items: unknown[]; nextSyncToken: string } = {
      items: [
        gEvent("event-1", "Planning", { location: "Room A" }),
        gEvent("event-2", "Standup"),
        // Cancelled before we ever saw it: never becomes a record.
        gEvent("event-x", "Never", { status: "cancelled" }),
      ],
      nextSyncToken: "sync-1",
    }
    setGoogleFetchForTest(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith("/calendars/primary/events")) {
        seen.push(url)
        return okJson(page)
      }
      return new Response("unexpected", { status: 500 })
    })

    const binding = await syncNow(connection.id)
    const concept = await pool.query<{ name: string; managed_by: string }>(
      `SELECT name, managed_by FROM concepts WHERE id = $1`,
      [binding?.conceptId],
    )
    expect(concept.rows[0]).toEqual({
      name: "Google - Calendar Event",
      managed_by: "google.calendar",
    })
    const first = await eventStates(binding)
    expect(Object.keys(first).sort()).toEqual(["event-1", "event-2"])
    expect(first["event-1"]).toMatchObject({ title: "Planning", location: "Room A" })
    expect(first["event-1"]?.startsAt).toBeTruthy()
    // The first run lists a window; it never sends a syncToken.
    expect(seen[0]?.searchParams.get("syncToken")).toBeNull()
    expect(seen[0]?.searchParams.get("timeMin")).toBeTruthy()

    // Incremental: an edit (location removed upstream → cleared) and a cancellation.
    page = {
      items: [
        gEvent("event-1", "Replanning"),
        gEvent("event-2", "Standup", { status: "cancelled" }),
      ],
      nextSyncToken: "sync-2",
    }
    const second = await syncNow(connection.id)
    expect(seen[1]?.searchParams.get("syncToken")).toBe("sync-1")
    expect(await eventStates(second)).toEqual({
      "event-1": expect.objectContaining({ title: "Replanning", location: null }),
    })
    expect(second?.cursor?.since).toBe("sync-2")
  })

  it("an expired syncToken (410) re-lists the window instead of failing", async () => {
    const actor = await signUpAndOrg()
    const connection = await calendarConnection(actor)
    let expired = false
    setGoogleFetchForTest(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith("/calendars/primary/events")) {
        if (expired && url.searchParams.get("syncToken"))
          return new Response("gone", { status: 410 })
        return okJson({
          items: [gEvent("event-1", expired ? "After" : "Before")],
          nextSyncToken: expired ? "sync-new" : "sync-old",
        })
      }
      return new Response("unexpected", { status: 500 })
    })
    await syncNow(connection.id)
    expired = true
    const binding = await syncNow(connection.id)
    expect((await eventStates(binding))["event-1"]?.title).toBe("After")
    expect(binding?.cursor?.since).toBe("sync-new")
    expect(binding?.lastError).toBeNull()
  })

  it("one meeting in two members' calendars is one record, kept until both drop it", async () => {
    const actor = await signUpAndOrg()
    const other = await createUserDirect({
      email: `u-${randomUUID()}@test.dev`,
      password: "password12345",
      name: "Other",
    })
    const a = await calendarConnection(actor)
    const b = await calendarConnection({ orgId: actor.orgId, userId: other.userId })
    setGoogleFetchForTest(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith("/calendars/primary/events")) {
        return okJson({ items: [gEvent("shared", "Kickoff")], nextSyncToken: "s" })
      }
      return new Response("unexpected", { status: 500 })
    })
    const bindingA = await syncNow(a.id)
    const bindingB = await syncNow(b.id)
    expect(bindingA?.conceptId).toBe(bindingB?.conceptId)
    expect(Object.keys(await eventStates(bindingA))).toEqual(["shared"])

    // A's copy is cancelled (e.g. removed from the invite): B still holds the record.
    const links = await pool.query<{ binding_id: string; record_id: string }>(
      `SELECT binding_id, record_id FROM integration_link WHERE external_id = 'shared' AND binding_id = ANY($1)`,
      [[bindingA?.id, bindingB?.id]],
    )
    expect(new Set(links.rows.map((r) => r.record_id)).size).toBe(1)
    const ref = (c: typeof a) => ({ id: c.id, orgId: c.orgId, userId: c.userId })
    expect(await applyRemoteDeletion(bindingA!, ref(a), "shared")).toBe(false)
    expect(Object.keys(await eventStates(bindingA))).toEqual(["shared"])
    expect(await applyRemoteDeletion(bindingB!, ref(b), "shared")).toBe(true)
    expect(await eventStates(bindingA)).toEqual({})
  })

  it("a push queues an incremental pull; redeliveries, handshakes and bad tokens don't", async () => {
    const actor = await signUpAndOrg()
    const connection = await calendarConnection(actor)
    const channelId = `channel-${randomUUID()}`
    await db.insert(googleCalendarSync).values({
      connectionId: connection.id,
      calendarId: "primary",
      watchChannelId: channelId,
      watchToken: "token-1",
    })
    const object = googleCalendarConnector.sync!.objects[0]!
    await enabledBinding(googleCalendarConnector, connection, object) // sync on
    const push = (n: string, state = "exists", token = "token-1") =>
      handleCalendarPush(
        new Request("http://localhost/push", {
          method: "POST",
          headers: new Headers({
            "x-goog-channel-id": channelId,
            "x-goog-channel-token": token,
            "x-goog-message-number": n,
            "x-goog-resource-state": state,
          }),
        }),
      )
    const pullJobs = async () =>
      (
        await pool.query(`SELECT 1 FROM jobs WHERE kind = $1 AND org_id = $2`, [
          PULL_JOB,
          actor.orgId,
        ])
      ).rowCount

    expect(await (await push("1", "sync")).json()).toEqual({ ok: true })
    expect(await pullJobs()).toBe(0)
    expect((await push("2", "exists", "forged")).status).toBe(403)
    expect(await pullJobs()).toBe(0)

    expect(await (await push("99")).json()).toEqual({ ok: true })
    expect(await (await push("99")).json()).toEqual({ ok: true, duplicate: true })
    expect(await pullJobs()).toBe(1)
  })
})

describe("Google connect scopes", () => {
  const oldEnv = { ...process.env }

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "client"
    process.env.GOOGLE_CLIENT_SECRET = "secret"
    process.env.GOOGLE_REDIRECT_URI = "http://localhost/api/integrations/google/callback"
    process.env.INTEGRATION_ENCRYPTION_KEY =
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
  })

  afterEach(() => {
    process.env = { ...oldEnv }
  })

  const connect = async (actor: { headers: Headers }, query = "") => {
    const res = await handleGoogleConnect(
      new Request(`http://localhost/api/integrations/google/connect${query}`, {
        headers: actor.headers,
      }),
    )
    if (res.status !== 302) return { res, scopes: [] as string[], url: null }
    const url = new URL(res.headers.get("location") ?? "")
    return { res, scopes: (url.searchParams.get("scope") ?? "").split(" "), url }
  }

  const setCapabilities = async (actor: { headers: Headers }, google: string[] | null) => {
    const headers = new Headers(actor.headers)
    headers.set("content-type", "application/json")
    const res = await updateIntegrationSettings(
      new Request("http://localhost/api/integrations/settings", {
        method: "POST",
        headers,
        body: JSON.stringify({ capabilities: { google } }),
      }),
    )
    expect(res.status).toBe(200)
  }

  it("requests calendar alone by default — no Gmail scope at all", async () => {
    const actor = await signUpAndOrg()
    const { scopes, url } = await connect(actor)
    expect(scopes).toEqual([GOOGLE_SCOPES.calendarEvents])
    expect(scopes.some((s) => s.includes("gmail"))).toBe(false)
    // Reconnecting must not silently re-grant scopes the org has since turned off.
    expect(url?.searchParams.has("include_granted_scopes")).toBe(false)
  })

  it("never requests a Gmail scope: the settings API refuses it and a stored selection is ignored", async () => {
    const actor = await signUpAndOrg()
    for (const id of ["gmail.metadata", "gmail.read", "gmail.send"]) {
      const res = await updateIntegrationSettings(
        new Request("http://localhost/api/integrations/settings", {
          method: "POST",
          headers: new Headers({
            ...Object.fromEntries(actor.headers),
            "content-type": "application/json",
          }),
          body: JSON.stringify({ capabilities: { google: ["calendar", id] } }),
        }),
      )
      expect(res.status, id).toBe(400)
    }

    // A selection written before the block (straight into the table, as an older
    // build would have) cannot widen the request either.
    await db.insert(orgIntegrationSettings).values({
      orgId: actor.orgId,
      enabledCapabilities: { google: ["calendar", "gmail.metadata", "gmail.read", "gmail.send"] },
    })
    const { scopes } = await connect(actor)
    expect(scopes).toEqual([GOOGLE_SCOPES.calendarEvents])
    expect(scopes.some((s) => s.includes("gmail"))).toBe(false)
  })

  it("lets a capability param narrow the request but never widen it", async () => {
    const actor = await signUpAndOrg()
    // The param cannot pull Gmail in.
    expect((await connect(actor, "?capability=gmail.send&capability=gmail.read")).res.status).toBe(
      400,
    )
    expect((await connect(actor, "?capability=calendar")).scopes).toEqual([
      GOOGLE_SCOPES.calendarEvents,
    ])
  })

  it("refuses to connect when every capability is disabled", async () => {
    const actor = await signUpAndOrg()
    await setCapabilities(actor, [])
    const { res } = await connect(actor)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error?: string }).error).toBe("NO_CAPABILITIES_ENABLED")
  })
})

describe("Gmail is disabled", () => {
  const oldEnv = { ...process.env }
  const urls: string[] = []

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "client"
    process.env.GOOGLE_CLIENT_SECRET = "secret"
    process.env.INTEGRATION_ENCRYPTION_KEY =
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = "push-secret"
    process.env.GOOGLE_PUBSUB_TOPIC = "projects/p/topics/t"
    urls.length = 0
    // Calendar answers; ANY other call is recorded and fails. Every test asserts the
    // recorded list holds no Gmail URL.
    setGoogleFetchForTest(async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes("/calendar/v3/calendars/primary/events")) {
        return okJson({ items: [], nextSyncToken: "sync-1" })
      }
      return new Response("unexpected", { status: 500 })
    })
  })

  afterEach(() => {
    setGoogleFetchForTest(fetch)
    process.env = { ...oldEnv }
  })

  const gmailUrls = () =>
    urls.filter((u) => u.includes("/gmail/") || u.includes("gmail.googleapis"))

  /** A connection whose token still carries every Gmail scope — i.e. one made before
   *  the block. The gates must hold on the code, not on what the token happens to say. */
  const legacyConnection = async (actor: { orgId: string; userId: string }) => {
    const [connection] = await db
      .insert(googleConnection)
      .values({
        orgId: actor.orgId,
        userId: actor.userId,
        email: `legacy-${randomUUID().slice(0, 8)}@test.dev`,
        scopes: [
          GOOGLE_SCOPES.calendarEvents,
          GOOGLE_SCOPES.gmailMetadata,
          GOOGLE_SCOPES.gmailReadonly,
          GOOGLE_SCOPES.gmailSend,
        ].join(" "),
        accessToken: encryptToken("access"),
        accessTokenExpiresAt: new Date(Date.now() + 5 * 60_000),
      })
      .returning()
    if (!connection) throw new Error("missing connection")
    return connection
  }

  const jsonRequest = (actor: { headers: Headers }, url: string, method: string, body?: unknown) =>
    new Request(url, {
      method,
      headers: new Headers({
        ...Object.fromEntries(actor.headers),
        "content-type": "application/json",
      }),
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  it("sync talks to Calendar only and mirrors no mail", async () => {
    const actor = await signUpAndOrg()
    const connection = await legacyConnection(actor)

    await syncNow(connection.id)

    expect(urls.length).toBeGreaterThan(0)
    expect(gmailUrls()).toEqual([])
    const [row] = await db
      .select()
      .from(googleConnection)
      .where(eq(googleConnection.id, connection.id))
    // No Email concept was provisioned, so nothing org-visible was created.
    expect(row?.gmailConceptId).toBeNull()
    for (const table of [googleGmailThread, googleGmailMessage, googleGmailSync]) {
      const rows = await db.select().from(table).where(eq(table.connectionId, connection.id))
      expect(rows).toHaveLength(0)
    }
  })

  it("refuses the thread list, the thread read and send with 410, calling nothing", async () => {
    const actor = await signUpAndOrg()
    await legacyConnection(actor)

    const calls = [
      await listGoogleThreads(
        jsonRequest(actor, "http://localhost/api/integrations/google/gmail/threads", "GET"),
      ),
      await getGoogleThread(
        jsonRequest(actor, "http://localhost/api/integrations/google/gmail/threads/t1", "GET"),
        "t1",
      ),
      await sendGoogleMail(
        jsonRequest(actor, "http://localhost/api/integrations/google/gmail/send", "POST", {
          to: "a@test.dev",
          subject: "hi",
          text: "body",
        }),
      ),
    ]
    for (const res of calls) {
      expect(res.status).toBe(410)
      expect(((await res.json()) as { error?: string }).error).toBe("GMAIL_DISABLED")
    }
    expect(urls).toEqual([])
  })

  it("still authenticates before refusing", async () => {
    const res = await listGoogleThreads(
      new Request("http://localhost/api/integrations/google/gmail/threads"),
    )
    expect(res.status).not.toBe(410)
    expect(res.status).toBeGreaterThanOrEqual(401)
  })

  describe("Pub/Sub push", () => {
    const push = (token: string | null, messageId: string) =>
      handleGmailPush(
        new Request(
          `http://localhost/api/integrations/google/gmail/push${token ? `?token=${token}` : ""}`,
          {
            method: "POST",
            body: JSON.stringify({
              message: {
                messageId,
                data: Buffer.from(JSON.stringify({ emailAddress: "a@test.dev" })).toString(
                  "base64url",
                ),
              },
            }),
          },
        ),
      )

    it("refuses a valid push with 410, records nothing and syncs nothing", async () => {
      const actor = await signUpAndOrg()
      const connection = await legacyConnection(actor)
      await db
        .update(googleConnection)
        .set({ email: "a@test.dev" })
        .where(eq(googleConnection.id, connection.id))
      const messageId = `m-${randomUUID()}`

      const res = await push("push-secret", messageId)

      expect(res.status).toBe(410)
      expect(urls).toEqual([])
      const dedupe = await db
        .select()
        .from(googleNotification)
        .where(eq(googleNotification.key, `gmail:${messageId}`))
      expect(dedupe).toHaveLength(0)
    })

    it("still rejects a bad token as before, rather than revealing the block", async () => {
      expect((await push("wrong", `m-${randomUUID()}`)).status).toBe(401)
      expect((await push(null, `m-${randomUUID()}`)).status).toBe(401)
    })
  })

  it("renews no Gmail watch even with a Pub/Sub topic configured", async () => {
    const actor = await signUpAndOrg()
    const connection = await legacyConnection(actor)

    // Resolves (does not throw), so the early return is what stopped it, not only the
    // transport refusing the request.
    await expect(renewWatches(connection.id)).resolves.toBeUndefined()

    expect(gmailUrls()).toEqual([])
    const rows = await db
      .select()
      .from(googleGmailSync)
      .where(eq(googleGmailSync.connectionId, connection.id))
    expect(rows).toHaveLength(0)
  })

  it("the transport refuses any Gmail URL, on either host, and still passes Calendar", async () => {
    const actor = await signUpAndOrg()
    const connection = await legacyConnection(actor)

    for (const url of [
      "https://www.googleapis.com/gmail/v1/users/me/profile",
      "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    ]) {
      await expect(googleRequest(connection.id, url), url).rejects.toMatchObject({ status: 410 })
    }
    expect(urls).toEqual([])

    await googleRequest(
      connection.id,
      "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    )
    expect(urls).toHaveLength(1)
  })

  it("status reports no Gmail watch", async () => {
    const actor = await signUpAndOrg()
    await legacyConnection(actor)
    const res = await googleStatus(
      jsonRequest(actor, "http://localhost/api/integrations/google/status", "GET"),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).not.toHaveProperty("gmailWatchExpiresAt")
  })
})
