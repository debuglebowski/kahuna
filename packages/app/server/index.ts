import "./env" // Load repo-root .env into process.env before any DB-touching import.
import path from "node:path"
import { healthCheck, MAX_UPLOAD_BYTES } from "#engine"
import { auth } from "./auth"
import { startAutomationRunner, startAutomationScheduleTick } from "./automations"
import { withClientIpHeader } from "./clientIp"
import { startDecayTick } from "./decay-tick"
import { startGoogleWatchRenewal } from "./google"
import { withApiSecurityHeaders, withAppSecurityHeaders } from "./headers"
import { initIdpRoles } from "./idpRoles"
import { assertEncryptionKey } from "./integrations/crypto"
import { startIntegrationSync } from "./integrations/worker"
import { startJobWorker } from "./jobs"
import { startRetentionTick } from "./retention-tick"
import { handleApi, isBetterAuthPath, isBlockedSsoPath } from "./router"
import { rpcHandler } from "./rpc"
import { AppRuntime } from "./runtime"
import { installGracefulShutdown } from "./shutdown"
import { startHub, streamHandler } from "./stream"
import { CURRENT_VERSION, startUpdateCheck } from "./version"

// Refuse to boot without the credential-encryption key (integrations + SSO secret).
assertEncryptionKey()

// Roles from the identity provider (idpRoles.ts): parse IDP_* against the org's
// roles and record the activation epoch BEFORE anything listens. Malformed config,
// an unknown target, or a leftover legacy SSO_ROLE* name fails the boot.
await initIdpRoles().catch((e) => {
  console.error("IdP role configuration:", e instanceof Error ? e.message : e)
  process.exit(1)
})

const port = Number(process.env.PORT ?? 3100)
const DIST = path.resolve(import.meta.dirname, "../dist")

// Boot the single process-wide LISTEN that powers the live-sync SSE stream,
// and the periodic decay tick that turns time-based band crossings into events.
startHub()
startDecayTick()
startRetentionTick()
// Durable job queue (blob deletions, integration pushes, …). SKIP LOCKED + leases,
// so it needs no ordering against the rest.
startJobWorker()
// Keeps every integration binding's pull on schedule (enqueues jobs only).
startIntegrationSync()
startGoogleWatchRenewal()
// Automations: the event-triggered runner taps the hub above (so it needs no
// second LISTEN), and the schedule tick claims due rows atomically. Both AFTER
// startHub, since the runner registers a tap on it.
startAutomationRunner()
startAutomationScheduleTick()
// Advisory-only "a newer image exists" poll. Needs no lock and no ordering
// against the above — it only writes to its own module-level memory.
startUpdateCheck()

const server = Bun.serve({
  port,
  // Must exceed the SSE heartbeat (25s in stream.ts): Bun's default 10s idle
  // kill fired BETWEEN pings and tore the live-sync stream down on a loop.
  // 60s keeps streams alive while still shedding genuinely dead connections.
  idleTimeout: 60,
  // Explicit, not Bun's 128 MB default: the largest body anything accepts is an
  // upload (MAX_UPLOAD_BYTES, raw — no multipart framing), and RPC bodies are
  // tiny. The upload route answers a declared over-cap length itself with a
  // clear 413; this is the backstop for everything else.
  maxRequestBodySize: MAX_UPLOAD_BYTES + 1024 * 1024,
  async fetch(req) {
    const url = new URL(req.url)
    // Security headers on EVERY response. `handleApi` is the one exception: the
    // attachment route needs the stricter deny-all/sandbox profile, so it sets
    // its own and is returned untouched (see `attachmentSecurityHeaders`).
    const secure = withAppSecurityHeaders

    // BetterAuth's own endpoints. Prefix-matched on a path boundary, NOT a bare
    // `startsWith("/api/auth")` — that also captures `/api/auth-config/*` (see
    // `isBetterAuthPath`).
    if (isBlockedSsoPath(url.pathname)) return secure(new Response("Not found", { status: 404 }))
    // `withClientIpHeader`: BetterAuth's rate limiter keys on the address it puts
    // there — see `CLIENT_IP_HEADER`.
    if (isBetterAuthPath(url.pathname)) return secure(await auth.handler(withClientIpHeader(req)))

    // Typed RPC endpoint (the application API).
    if (url.pathname === "/api/rpc") return secure(await rpcHandler(req))

    // Live/reactive sync: per-org SSE feed of event envelopes.
    if (url.pathname === "/api/stream") return secure(await streamHandler(req))

    if (url.pathname === "/api/health") {
      // Probe the live runtime's pool — reflects real DB health, no per-request churn.
      // Log the cause: building the runtime also builds the BlobStore layer, and a
      // driver that rejects its config (azure does) throws HERE. Swallowing that
      // left an operator with an unhealthy container and no reason for it.
      const ok = await AppRuntime.runPromise(healthCheck).catch((e) => {
        console.error("health check failed:", e instanceof Error ? e.message : e)
        return false
      })
      return secure(Response.json({ ok }, { status: ok ? 200 : 503 }))
    }

    // Application API. Gets the app profile unless the handler already set its
    // own CSP — which the attachment route does, deliberately stricter.
    const apiRes = await handleApi(req)
    if (apiRes) return withApiSecurityHeaders(apiRes)
    if (url.pathname.startsWith("/api/"))
      return secure(Response.json({ error: "NOT_FOUND" }, { status: 404 }))

    // Static SPA (built by `vite build`) with client-side-routing fallback.
    const rel = url.pathname === "/" ? "/index.html" : url.pathname
    const file = Bun.file(path.join(DIST, rel))
    if (await file.exists()) return secure(new Response(file))
    const index = Bun.file(path.join(DIST, "index.html"))
    if (await index.exists()) return secure(new Response(index))
    return secure(new Response("Kahuna — run `vite build` to serve the SPA.", { status: 200 }))
  },
})

installGracefulShutdown(server)

console.log(`Kahuna ${CURRENT_VERSION} listening on http://localhost:${server.port}`)
