import { UPLOAD_FILENAME_HEADER, UPLOAD_NOTE_HEADER } from "@kahunalabs/contract"
import { and, eq, sql } from "drizzle-orm"
import { member, organization, user } from "#db"
import { MAX_UPLOAD_BYTES, type UploadOwner } from "#engine"
import { queryAnalytics } from "./analytics"
import {
  apolloStatus,
  connectApollo,
  disconnectApollo,
  enrichRecordForRequest,
  importForRequest,
  searchForRequest,
} from "./apollo"
import { attachmentResponse } from "./attachmentResponse"
import { auth } from "./auth"
import {
  clayStatus,
  connectClay,
  disconnectClay,
  enrichForRequest as enrichClayForRequest,
  handleClayCallback,
} from "./clay"
import { approveDevice, devicePage, pollDevice, startDevice } from "./cli-auth"
import { db, pool } from "./db"
import {
  disconnectGoogle,
  getGoogleThread,
  googleStatus,
  handleCalendarPush,
  handleGmailPush,
  handleGoogleCallback,
  handleGoogleConnect,
  listGoogleThreads,
  sendGoogleMail,
  upsertGoogleCalendarEvent,
} from "./google"
import { attachmentSecurityHeaders } from "./headers"
import { integrationSettingsStatus, updateIntegrationSettings } from "./integrationSettings"
import { handleSyncRoute } from "./integrations/syncRoutes"
import {
  closeLinearIssueForRequest,
  connectLinear,
  disconnectLinear,
  handleLinearWebhook,
  linearStatus,
  updateLinearIssueForRequest,
} from "./linear"
import { syncMembershipRole } from "./membership"
import { canConfigure } from "./policy"
import {
  connectPosthog,
  disconnectPosthog,
  handlePosthogWebhook,
  listPosthogPersons,
  posthogStatus,
  syncPosthogForRequest,
} from "./posthog"
import { fromBrowser } from "./rpcProtocol"
import type { UseCaseResult } from "./runtime"
import { clientIp, routeOf, securityEvent } from "./securityLog"
import { logDenied, resolveOrg, resolveOwner, roleOf, runScoped } from "./session"
import {
  disconnectSlack,
  disconnectSlackUser,
  handleInteractivity,
  handleSlackCallback,
  handleSlackConnect,
  handleSlackEvents,
  handleSlackUserConnect,
  handleSlashCommand,
  listSlackChannels,
  postSlackMessageAsMeForRequest,
  postSlackMessageForRequest,
  slackStatus,
  syncSlackForRequest,
} from "./slack"
import {
  authConfigStatus,
  deleteSsoProvider,
  publicAuthMethods,
  saveSsoProvider,
  updateAuthMethods,
} from "./sso"
import {
  addFileVersion,
  downloadAttachment,
  downloadFileVersion,
  purgeMemberData,
  uploadAttachment,
} from "./use-cases"
import { versionInfo } from "./version"
import { connectZero, disconnectZero, zeroStatus } from "./zero"

// Security headers are applied centrally in index.ts (`withApiSecurityHeaders`),
// so the many JSON responses below don't each have to remember them. The one
// exception is the attachment route, which sets the STRICTER deny-all profile
// itself and is left alone.
const json = (r: UseCaseResult<unknown>) =>
  Response.json(r.ok ? r.data : { error: r.code, detail: r.detail }, { status: r.status })

const tooLarge = (sizeBytes: number) =>
  Response.json(
    { error: "ATTACHMENT_TOO_LARGE", detail: { sizeBytes, maxBytes: MAX_UPLOAD_BYTES } },
    { status: 413 },
  )

/** Why a multipart upload was refused, worded for the client that sent it. */
export const multipartRefusal = (browser: boolean): string =>
  browser
    ? "This page is out of date and uploads in a format the server no longer accepts. Reload the app."
    : "This kahuna CLI uploads in a format the server no longer accepts. Run `kahuna cli update`."

/**
 * The three upload routes, sharing everything but the owner. The body IS the
 * file (raw bytes, `content-type` = its type, filename in `x-file-name`) and is
 * streamed straight into blob storage — never `formData()`, which buffers the
 * whole body, and a 100 MB upload or two would OOM the 1 GiB replica.
 *
 * A declared Content-Length over the cap is refused before a byte is read. The
 * engine counts the real bytes as they stream and cuts the body off past the cap,
 * which covers a chunked body that declares nothing.
 */
const uploadRoute = (req: Request, owner: UploadOwner): Promise<Response> =>
  rawUpload(req, (filename, mimeType, body) => uploadAttachment(owner, filename, mimeType, body))

/** A new version of an existing record file — same wire format as an upload,
 *  plus an optional note in `x-version-note` (percent-encoded). */
const versionUploadRoute = (req: Request, attachmentId: string): Promise<Response> => {
  let note: string | undefined
  try {
    note = decodeURIComponent(req.headers.get(UPLOAD_NOTE_HEADER) ?? "").trim() || undefined
  } catch {
    return Promise.resolve(
      Response.json({ error: `malformed ${UPLOAD_NOTE_HEADER}` }, { status: 400 }),
    )
  }
  return rawUpload(req, (filename, mimeType, body) =>
    addFileVersion(attachmentId, { filename, mimeType, note, data: body }),
  )
}

const rawUpload = async (
  req: Request,
  run: (
    filename: string,
    mimeType: string | undefined,
    body: ReadableStream<Uint8Array>,
  ) => Parameters<typeof runScoped<unknown, unknown>>[1],
): Promise<Response> => {
  const declared = req.headers.get("content-length")
  if (declared !== null && Number(declared) > MAX_UPLOAD_BYTES) return tooLarge(Number(declared))
  // The pre-streaming wire format. Only a stale client sends it — a browser tab on
  // an old build, or a kahuna CLI ≤ 0.0.19 — so say which one to update rather
  // than storing the multipart framing as the file. `error` is the text both old
  // clients print verbatim.
  if (req.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data"))
    return Response.json({ error: multipartRefusal(fromBrowser(req)) }, { status: 415 })
  let filename = ""
  try {
    filename = decodeURIComponent(req.headers.get(UPLOAD_FILENAME_HEADER) ?? "").trim()
  } catch {
    return Response.json({ error: `malformed ${UPLOAD_FILENAME_HEADER}` }, { status: 400 })
  }
  if (!filename) return Response.json({ error: "file name required" }, { status: 400 })
  if (!req.body || declared === "0")
    return Response.json({ error: "file is empty" }, { status: 400 })
  const mimeType = req.headers.get("content-type") || undefined
  return json(await runScoped(req, run(filename, mimeType, req.body)))
}

/**
 * Plain-HTTP routes that don't fit JSON-RPC: binary attachment upload/download.
 * Everything else goes through the typed RPC endpoint (`/api/rpc`). Returns null
 * when nothing matches.
 */
/**
 * Does this path belong to BetterAuth's own handler (basePath `/api/auth`)?
 *
 * The boundary is load-bearing. A bare `startsWith("/api/auth")` also swallows
 * `/api/auth-config/*` — our OWN routes — and hands them to BetterAuth, which
 * 404s an unknown path with an empty body. That made the entire Settings →
 * Authentication page dead in the browser while every test stayed green,
 * because the tests call the handlers directly and never cross this dispatch.
 * Any future `/api/auth<something>` route needs the same care.
 */
export const isBetterAuthPath = (pathname: string): boolean =>
  pathname === "/api/auth" || pathname.startsWith("/api/auth/")

/**
 * The SSO plugin's provider-management endpoints. The browser never needs them:
 * providers are configured through `server/sso.ts` (owner-only), which calls
 * `auth.api` in-process. Left reachable over HTTP, `/sso/register` lets ANY
 * signed-in user register their own OIDC provider. Sign-in and the callbacks
 * (`/sign-in/sso`, `/sso/callback/*`) stay open. The last two exist only while
 * domain verification is on (a provider in deployment config, auth.ts); they
 * would mark a Settings-registered provider trusted.
 */
const SSO_MANAGEMENT = [
  "register",
  "update-provider",
  "delete-provider",
  "providers",
  "get-provider",
  "request-domain-verification",
  "verify-domain",
]
export const isBlockedSsoPath = (pathname: string): boolean =>
  SSO_MANAGEMENT.some(
    (e) => pathname === `/api/auth/sso/${e}` || pathname.startsWith(`/api/auth/sso/${e}/`),
  )

export const handleApi = async (req: Request): Promise<Response | null> => {
  const url = new URL(req.url)
  const p = url.pathname
  if (!p.startsWith("/api/")) return null
  const seg = p.split("/").filter(Boolean) // ["api", ...]
  const m = req.method

  // Which build is this, and is a newer one published? Session-gated (any
  // member): the running version is a fingerprint useful to an attacker for
  // matching known CVEs, so it is not public. Advisory only — see version.ts.
  if (seg[1] === "version" && !seg[2] && m === "GET") {
    const org = await resolveOrg(req)
    if (!org.ok) return Response.json({ error: org.code }, { status: org.status })
    return Response.json(versionInfo())
  }

  // Org authentication config: the OIDC provider + the sign-in method toggles.
  // Mounted at /api/auth-config, NOT under /api/auth — that whole prefix is
  // handed to better-auth's own handler in index.ts before this router sees it.
  if (seg[1] === "auth-config") {
    // Unauthenticated by design — the sign-in page needs it before a session
    // exists. Toggles + the SSO provider id, nothing else; see publicAuthMethods.
    if (seg[2] === "public" && !seg[3] && m === "GET") return publicAuthMethods()
    if (seg[2] === "sso" && !seg[3] && m === "GET") return authConfigStatus(req)
    if (seg[2] === "sso" && !seg[3] && m === "POST") return saveSsoProvider(req)
    if (seg[2] === "sso" && !seg[3] && m === "DELETE") return deleteSsoProvider(req)
    if (seg[2] === "methods" && !seg[3] && m === "POST") return updateAuthMethods(req)
  }

  // Browser hand-off for the CLI. Deliberately NOT under /api/auth (that whole
  // prefix belongs to BetterAuth's own handler) and deliberately not an RPC —
  // the approval page has to be a plain GET a browser can open.
  if (seg[1] === "cli") {
    // The device flow: the CLI starts one and polls; the person approves in any
    // browser, on any machine. Nothing is redirected to a loopback address, so
    // this works over ssh and from a phone.
    // GET only shows the code; approval is the same-origin POST.
    if (seg[2] === "device" && seg[3] === "approve" && m === "POST") return approveDevice(req)
    if (seg[2] === "device" && !seg[3] && m === "GET") return devicePage(req)
    if (seg[2] === "device" && !seg[3] && m === "POST") return startDevice(req)
    if (seg[2] === "device" && seg[3] === "poll" && m === "POST") return pollDevice(req)
  }

  // Per-org overrides for the connector toggles. Sibling of the connectors
  // rather than a sub-route of any one of them — the payload covers all six.
  // Connector-agnostic sync: bindings (one-/two-way), conflicts, failed sync jobs.
  if (seg[1] === "integrations" && seg[2] === "sync") return handleSyncRoute(req, seg)

  if (seg[1] === "integrations" && seg[2] === "settings" && !seg[3]) {
    if (m === "GET") return integrationSettingsStatus(req)
    if (m === "POST") return updateIntegrationSettings(req)
  }

  if (seg[1] === "integrations" && seg[2] === "google") {
    if (seg[3] === "connect" && m === "GET") return handleGoogleConnect(req)
    if (seg[3] === "callback" && m === "GET") return handleGoogleCallback(req)
    if (seg[3] === "status" && m === "GET") return googleStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectGoogle(req)
    if (seg[3] === "calendar" && seg[4] === "push" && m === "POST") return handleCalendarPush(req)
    if (seg[3] === "calendar" && !seg[4] && m === "POST") return upsertGoogleCalendarEvent(req)
    if (seg[3] === "calendar" && seg[4] && m === "PATCH")
      return upsertGoogleCalendarEvent(req, seg[4])
    if (seg[3] === "gmail" && seg[4] === "push" && m === "POST") return handleGmailPush(req)
    if (seg[3] === "gmail" && seg[4] === "threads" && !seg[5] && m === "GET")
      return listGoogleThreads(req)
    if (seg[3] === "gmail" && seg[4] === "threads" && seg[5] && m === "GET")
      return getGoogleThread(req, seg[5])
    if (seg[3] === "gmail" && seg[4] === "send" && m === "POST") return sendGoogleMail(req)
  }

  if (seg[1] === "integrations" && seg[2] === "analytics") {
    if (seg[3] === "query" && m === "POST") return queryAnalytics(req)
  }

  if (seg[1] === "integrations" && seg[2] === "posthog") {
    if (seg[3] === "connect" && m === "POST") return connectPosthog(req)
    if (seg[3] === "status" && m === "GET") return posthogStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectPosthog(req)
    if (seg[3] === "sync" && m === "POST") return syncPosthogForRequest(req)
    if (seg[3] === "persons" && m === "GET") return listPosthogPersons(req)
    if (seg[3] === "webhook" && m === "POST") return handlePosthogWebhook(req)
  }

  if (seg[1] === "integrations" && seg[2] === "linear") {
    if (seg[3] === "connect" && m === "POST") return connectLinear(req)
    if (seg[3] === "status" && m === "GET") return linearStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectLinear(req)
    if (seg[3] === "webhook" && m === "POST") return handleLinearWebhook(req)
    if (seg[3] === "issues" && seg[4] && seg[5] === "close" && m === "POST")
      return closeLinearIssueForRequest(req, seg[4])
    if (seg[3] === "issues" && seg[4] && !seg[5] && m === "POST")
      return updateLinearIssueForRequest(req, seg[4])
  }

  if (seg[1] === "integrations" && seg[2] === "zero") {
    if (seg[3] === "connect" && m === "POST") return connectZero(req)
    if (seg[3] === "status" && m === "GET") return zeroStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectZero(req)
  }

  if (seg[1] === "integrations" && seg[2] === "slack") {
    if (seg[3] === "connect" && m === "GET") return handleSlackConnect(req)
    if (seg[3] === "callback" && m === "GET") return handleSlackCallback(req)
    if (seg[3] === "status" && m === "GET") return slackStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectSlack(req)
    if (seg[3] === "user" && seg[4] === "connect" && m === "GET") return handleSlackUserConnect(req)
    if (seg[3] === "user" && seg[4] === "disconnect" && m === "POST")
      return disconnectSlackUser(req)
    if (seg[3] === "sync" && m === "POST") return syncSlackForRequest(req)
    if (seg[3] === "channels" && m === "GET") return listSlackChannels(req)
    if (seg[3] === "post" && m === "POST") return postSlackMessageForRequest(req)
    if (seg[3] === "post-as-me" && m === "POST") return postSlackMessageAsMeForRequest(req)
    if (seg[3] === "events" && m === "POST") return handleSlackEvents(req)
    if (seg[3] === "commands" && m === "POST") return handleSlashCommand(req)
    if (seg[3] === "interactivity" && m === "POST") return handleInteractivity(req)
  }

  if (seg[1] === "integrations" && seg[2] === "apollo") {
    if (seg[3] === "connect" && m === "POST") return connectApollo(req)
    if (seg[3] === "status" && m === "GET") return apolloStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectApollo(req)
    if (seg[3] === "enrich" && m === "POST") return enrichRecordForRequest(req)
    if (seg[3] === "search" && m === "POST") return searchForRequest(req)
    if (seg[3] === "import" && m === "POST") return importForRequest(req)
  }

  if (seg[1] === "integrations" && seg[2] === "clay") {
    if (seg[3] === "connect" && m === "POST") return connectClay(req)
    if (seg[3] === "status" && m === "GET") return clayStatus(req)
    if (seg[3] === "disconnect" && m === "POST") return disconnectClay(req)
    // Push a record version into the Clay table (async round-trip; enriched data
    // returns via the callback below).
    if (seg[3] === "enrich" && m === "POST") return enrichClayForRequest(req)
    // Clay → KM enriched callback. No session: routed by ?cid= and verified by
    // the shared callback secret (see handleClayCallback).
    if (seg[3] === "callback" && m === "POST") return handleClayCallback(req)
  }

  // Raw-body upload onto a record, or into a Files widget's own bucket
  // (reads/mutations of the metadata are typed RPCs — listFiles/archiveFile/
  // restoreFile/deleteFile/purgeBucket).
  // `?field=<fieldId>` uploads straight into that file property of the record
  // (validated in the engine: live, kind file, same concept, not synced).
  if (seg[1] === "records" && seg[2] && seg[3] === "attachments" && m === "POST")
    return uploadRoute(req, {
      recordId: seg[2],
      fieldId: new URL(req.url).searchParams.get("field") || null,
    })
  // Upload for a record that doesn't exist yet: owner-less and uploader-only
  // until `createRecord({ files })` claims it; swept after it expires.
  if (seg[1] === "attachments" && seg[2] === "staged" && !seg[3] && m === "POST")
    return uploadRoute(req, { staged: true })
  // A new version of a record file (listFileVersions/… are typed RPCs).
  if (seg[1] === "attachments" && seg[2] && seg[3] === "versions" && !seg[4] && m === "POST")
    return versionUploadRoute(req, seg[2])
  if (seg[1] === "buckets" && seg[2] && seg[3] === "attachments" && m === "POST")
    return uploadRoute(req, {
      bucketId: seg[2],
      // Anything but an explicit shared=false means listable at org scope.
      shared: new URL(req.url).searchParams.get("shared") !== "false",
    })

  // Org rename / logo. Ours rather than `authClient.organization.update` — BetterAuth
  // decides that endpoint from the caller's MEMBERSHIP tier, and an administrator is
  // a membership-`member` holding the Admin role now, so it would refuse them.
  // Schema/settings administration, so it stays on blanket org-`configure` (the
  // default `canConfigure` resource) rather than the narrower `member`/`role` gates
  // the two member-roster routes below use.
  if (seg[1] === "org" && !seg[2] && m === "POST") {
    const org = await resolveOrg(req)
    if (!org.ok) return Response.json({ error: org.code }, { status: org.status })
    const role = await roleOf(org.actor, org.orgId)
    if (!(await canConfigure(org.orgId, org.actor, role))) {
      logDenied(req, "FORBIDDEN", { ...org, required: "configure:org" })
      return Response.json({ error: "FORBIDDEN" }, { status: 403 })
    }

    const body = (await req.json().catch(() => null)) as {
      name?: string
      logo?: string | null
    } | null
    const name = body?.name?.trim()
    if (name !== undefined && name.length === 0)
      return Response.json({ error: "NAME_REQUIRED" }, { status: 400 })

    const [updated] = await db
      .update(organization)
      .set({
        ...(name === undefined ? {} : { name }),
        ...(body?.logo === undefined ? {} : { logo: body.logo || null }),
      })
      .where(eq(organization.id, org.orgId))
      .returning({ id: organization.id, name: organization.name, logo: organization.logo })
    if (!updated) return Response.json({ error: "NO_SUCH_ORG" }, { status: 404 })
    securityEvent({
      event: "org.updated",
      outcome: "success",
      actor: org.actor,
      orgId: org.orgId,
      route: routeOf(req),
      ip: clientIp(req.headers),
      detail: { nameChanged: name !== undefined, logoChanged: body?.logo !== undefined },
    })
    return Response.json(updated)
  }

  // Team management: add an EXISTING user to the active org by email. No
  // invitation/email flow — the user must already have an account.
  //
  // Gated on `configure` on `member`, not blanket org-configure — this is the
  // member roster, not schema/settings administration, and the two are now
  // separately grantable.
  if (seg[1] === "org" && seg[2] === "members" && !seg[3] && m === "POST") {
    const org = await resolveOrg(req)
    if (!org.ok) return Response.json({ error: org.code }, { status: org.status })
    const role = await roleOf(org.actor, org.orgId)
    if (!(await canConfigure(org.orgId, org.actor, role, { type: "member" }))) {
      logDenied(req, "FORBIDDEN", { ...org, required: "configure:member" })
      return Response.json({ error: "FORBIDDEN" }, { status: 403 })
    }

    const body = (await req.json().catch(() => null)) as {
      email?: string
      role?: string
    } | null
    const email = body?.email?.trim()
    // Everyone joins as a plain member. Membership carries only the owner flag now;
    // what someone may DO is the access roles they hold, granted after they join.
    if (!email) return Response.json({ error: "EMAIL_REQUIRED" }, { status: 400 })

    // Case-insensitive EXACT match. `ilike` is a pattern match, so `%` and `_` in
    // the request body would be wildcards: `{"email":"%"}` used to match the
    // first user in the table — any user, in any org — and add THEM to this org.
    // Compare lowercased equality instead, which has no pattern semantics at all.
    const [target] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(sql`lower(${user.email})`, email.toLowerCase()))
      .limit(1)
    if (!target) return Response.json({ error: "NO_SUCH_USER" }, { status: 404 })
    if (await roleOf(target.id, org.orgId))
      return Response.json({ error: "ALREADY_MEMBER" }, { status: 409 })

    try {
      // NO `headers`. BetterAuth would otherwise check the CALLER's membership tier,
      // and an administrator is a membership-`member` holding the Admin role now —
      // it would refuse them. Authorization already happened above, on our rules;
      // this call is the write. (`addMember` accepts a headerless "system action";
      // `updateMemberRole` and `removeMember` do not, which is why those two write
      // the table directly.)
      const member = await auth.api.addMember({
        body: { userId: target.id, role: "member", organizationId: org.orgId },
      })
      // `afterAddMember` in auth.ts already synced their access roles — belt and
      // braces for the case where the hook is bypassed by a future BetterAuth change.
      await syncMembershipRole(org.orgId, target.id, "member")
      securityEvent({
        event: "member.added",
        outcome: "success",
        actor: org.actor,
        orgId: org.orgId,
        targetKind: "user",
        targetId: target.id,
        route: routeOf(req),
        ip: clientIp(req.headers),
        detail: { role: "member" },
      })
      return Response.json(member, { status: 201 })
    } catch (e) {
      securityEvent({
        event: "member.added",
        outcome: "failure",
        actor: org.actor,
        orgId: org.orgId,
        targetKind: "user",
        targetId: target.id,
        reason: "ADD_FAILED",
        route: routeOf(req),
      })
      return Response.json({ error: "ADD_FAILED", detail: String(e) }, { status: 500 })
    }
  }

  // ── THE OWNER TOGGLE ───────────────────────────────────────────────────────
  //
  // Membership is `owner | member` and carries nothing else: what someone may DO is
  // the access roles they hold. So this route only makes and unmakes owners.
  //
  // OWNER-ONLY, not configure-gated. Owner is no longer an unconditional bypass
  // (see the Layer 0 floor, `runtime.ts:sessionScope`) but it is still the one
  // membership fact nothing can edit away — handing it out is the most privileged
  // act in the app, and an administrator who holds `configure` on `org` through a
  // role of their own making could otherwise promote themselves past the rules
  // that define them. The same reasoning gates the SSO settings (see `resolveOwner`).
  //
  // The last-owner check is enforced HERE rather than in the UI that draws the menu:
  // a hand-rolled request could otherwise leave an org with no owner and nobody able
  // to restore one.
  if (seg[1] === "org" && seg[2] === "members" && seg[3] && seg[4] === "role" && m === "POST") {
    const org = await resolveOwner(req)
    if (!org.ok) return Response.json({ error: org.code }, { status: org.status })

    const body = (await req.json().catch(() => null)) as { role?: string } | null
    const next = body?.role
    if (next !== "owner" && next !== "member")
      return Response.json({ error: "INVALID_ROLE" }, { status: 400 })

    const userId = seg[3]
    const current = await roleOf(userId, org.orgId)
    if (!current) return Response.json({ error: "NO_SUCH_MEMBER" }, { status: 404 })

    if (current === "owner" && next !== "owner") {
      const owners = await db
        .select({ userId: member.userId })
        .from(member)
        .where(and(eq(member.organizationId, org.orgId), eq(member.role, "owner")))
      if (owners.length <= 1) return Response.json({ error: "LAST_OWNER" }, { status: 409 })
    }

    const [target] = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, org.orgId)))
      .limit(1)
    if (!target) return Response.json({ error: "NO_SUCH_MEMBER" }, { status: 404 })

    try {
      const updated = await auth.api.updateMemberRole({
        body: { memberId: target.id, role: next, organizationId: org.orgId },
        // Headers ARE passed here, unlike addMember: this route is owner-only, so
        // BetterAuth's own tier check is satisfied by the same caller our gate just
        // approved. No bypass needed, and none invented.
        headers: req.headers,
      })
      securityEvent({
        event: "member.role_changed",
        outcome: "success",
        actor: org.actor,
        orgId: org.orgId,
        targetKind: "user",
        targetId: userId,
        route: routeOf(req),
        ip: clientIp(req.headers),
        detail: { from: current, to: next },
      })
      return Response.json(updated)
    } catch (e) {
      securityEvent({
        event: "member.role_changed",
        outcome: "failure",
        actor: org.actor,
        orgId: org.orgId,
        targetKind: "user",
        targetId: userId,
        reason: "ROLE_UPDATE_FAILED",
        route: routeOf(req),
      })
      return Response.json({ error: "ROLE_UPDATE_FAILED", detail: String(e) }, { status: 500 })
    }
  }

  // Member purge: permanently remove a DEACTIVATED member from the org —
  // BetterAuth membership first, then the engine's per-member data (page +
  // deactivation marker). Mirrors the archive→purge convention: an active member
  // must be deactivated before they can be deleted. The user account itself is
  // never touched (it may belong to other orgs). Same `member` gate as adding one.
  if (seg[1] === "org" && seg[2] === "members" && seg[3] && m === "DELETE") {
    const org = await resolveOrg(req)
    if (!org.ok) return Response.json({ error: org.code }, { status: org.status })
    const role = await roleOf(org.actor, org.orgId)
    if (!(await canConfigure(org.orgId, org.actor, role, { type: "member" }))) {
      logDenied(req, "FORBIDDEN", { ...org, required: "configure:member" })
      return Response.json({ error: "FORBIDDEN" }, { status: 403 })
    }

    const userId = seg[3]
    const targetRole = await roleOf(userId, org.orgId)
    if (!targetRole) return Response.json({ error: "NO_SUCH_MEMBER" }, { status: 404 })
    const deactivated = await pool.query(
      "SELECT 1 FROM member_deactivations WHERE org_id = $1 AND user_id = $2 LIMIT 1",
      [org.orgId, userId],
    )
    if (deactivated.rows.length === 0)
      return Response.json({ error: "NOT_DEACTIVATED" }, { status: 409 })

    const [target] = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, org.orgId)))
      .limit(1)
    if (!target) return Response.json({ error: "NO_SUCH_MEMBER" }, { status: 404 })

    try {
      // A DIRECT DELETE, not `auth.api.removeMember`.
      //
      // That API insists on `headers` and then re-decides authorization from the
      // caller's MEMBERSHIP tier — which an administrator no longer has, since Admin
      // is an access role and membership carries only the owner flag. Passing the
      // caller's headers would refuse the very people this route is gated for, and
      // forging a session to satisfy it would be worse than owning the write.
      //
      // Authorization already happened above, against our rules. The row is the only
      // thing BetterAuth is contributing, and `member` has no dependent rows on its
      // side (sessions key on user, not membership). Access-role assignments are
      // cleared by `purgeMemberData` below.
      await db
        .delete(member)
        .where(and(eq(member.userId, userId), eq(member.organizationId, org.orgId)))
    } catch (e) {
      securityEvent({
        event: "member.removed",
        outcome: "failure",
        actor: org.actor,
        orgId: org.orgId,
        targetKind: "user",
        targetId: userId,
        reason: "REMOVE_FAILED",
        route: routeOf(req),
      })
      return Response.json({ error: "REMOVE_FAILED", detail: String(e) }, { status: 500 })
    }
    securityEvent({
      event: "member.removed",
      outcome: "success",
      actor: org.actor,
      orgId: org.orgId,
      targetKind: "user",
      targetId: userId,
      route: routeOf(req),
      ip: clientIp(req.headers),
    })
    return json(await runScoped(req, purgeMemberData(userId)))
  }

  // Binary download. `?inline=1` serves with an inline disposition so the
  // browser renders previews natively (img/pdf) instead of saving — but ONLY for
  // types that cannot execute; see `attachmentResponse`.
  if (seg[1] === "attachments" && seg[2] && seg[3] === "download" && m === "GET") {
    const result = await runScoped(req, downloadAttachment(seg[2]))
    if (!result.ok)
      return Response.json(
        { error: result.code },
        { status: result.status, headers: attachmentSecurityHeaders() },
      )
    // Streamed from blob storage, never held whole in memory.
    const { attachment, body } = result.data as {
      attachment: { filename: string; mimeType: string | null }
      body: ReadableStream<Uint8Array>
    }
    return attachmentResponse(attachment, body, url.searchParams.has("inline"))
  }
  // One version's bytes — same headers/CSP as the file's own download, served
  // under the name that version was uploaded as.
  if (
    seg[1] === "attachments" &&
    seg[2] &&
    seg[3] === "versions" &&
    seg[4] &&
    seg[5] === "download" &&
    m === "GET"
  ) {
    const n = Number(seg[4])
    if (!Number.isInteger(n) || n < 1)
      return Response.json(
        { error: "NOT_FOUND" },
        { status: 404, headers: attachmentSecurityHeaders() },
      )
    const result = await runScoped(req, downloadFileVersion(seg[2], n))
    if (!result.ok)
      return Response.json(
        { error: result.code },
        { status: result.status, headers: attachmentSecurityHeaders() },
      )
    const { version, body } = result.data as {
      version: { filename: string; mimeType: string | null }
      body: ReadableStream<Uint8Array>
    }
    return attachmentResponse(version, body, url.searchParams.has("inline"))
  }

  return null
}
