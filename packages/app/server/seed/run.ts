import "../env" // Load repo-root .env before the engine reads DATABASE_URL.
import { runEngineOrThrow, systemScope } from "../runtime"
import { seedKahuna } from "./seed"

/**
 * CLI: `bun server/seed/run.ts <orgId>` — (re)apply the org setup (roles, Admin
 * for the actor, task statuses + priorities). Creates no concepts. The org id is a
 * BetterAuth organization.id (Tier-0). Safe to re-run.
 */
const orgId = process.argv[2] ?? process.env.SEED_ORG_ID
if (!orgId) {
  console.error("usage: bun server/seed/run.ts <orgId>")
  process.exit(1)
}

await runEngineOrThrow(systemScope(orgId, "system"), seedKahuna)
console.log(`Org setup applied to ${orgId}`)
process.exit(0)
