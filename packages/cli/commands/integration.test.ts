import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * `integration …` against a fake deployment. What is asserted is the WIRE —
 * the binding ids and field ids the server receives — because a name that
 * reaches the server unresolved fails nowhere visible.
 */
const calls = vi.hoisted(() => [] as Array<{ proc: string; payload: unknown }>)
const state = vi.hoisted(() => ({ workspaces: 1 }))

vi.mock("../transport.ts", () => {
  const binding = (id: string, connector: string, objectType: string, over = {}) => ({
    id,
    connector,
    connectorLabel: connector,
    objectType,
    conceptId: null,
    conceptName: null,
    mode: "one_way",
    canTwoWay: true,
    enabled: false,
    resetting: false,
    mine: true,
    ownerName: "Me",
    lastSyncAt: null,
    lastFullSyncAt: null,
    lastError: null,
    pendingRecords: 0,
    openConflicts: 0,
    ...over,
  })
  const reply: Record<string, (p: never) => unknown> = {
    listSyncBindings: () => [
      binding("b-company-0001", "zero", "company"),
      binding("b-deal-0002", "zero", "deal"),
      binding("b-event-0003", "google.calendar", "event", { ownerName: "Anna" }),
      binding("b-event-0004", "google.calendar", "event", { ownerName: "Bo" }),
    ],
    getSyncMapping: () => ({
      bindingId: "b-company-0001",
      connectorLabel: "Zero",
      objectType: "company",
      defaultConceptName: "Zero Company",
      conceptId: null,
      fieldMap: { "f-zname": "name" },
      matchKey: null,
      configured: false,
      enabled: false,
      source: [
        { key: "name", name: "Name", kind: "text", options: null, writable: true },
        { key: "domain", name: "Domain", kind: "text", options: null, writable: true },
      ],
      concepts: [
        {
          id: "c-zero",
          name: "Zero Company",
          fields: [
            { id: "f-zname", name: "Name", kind: "text", accepts: ["name"], required: true },
          ],
        },
        {
          id: "c-vendor",
          name: "Vendor",
          fields: [
            {
              id: "f-vname",
              name: "Name",
              kind: "text",
              accepts: ["name", "domain"],
              required: true,
            },
            { id: "f-web", name: "Website", kind: "url", accepts: ["domain"], required: false },
          ],
        },
      ],
    }),
    getSyncResetPreview: () => ({ purge: 12, keep: 3 }),
    startSlackUserConnect: () => ({ url: "https://slack.com/oauth/v2/authorize?state=u" }),
    startGoogleConnect: () => ({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=g" }),
    listConcepts: () => [{ id: "c-vendor", slug: "vendor", name: "Vendor" }],
    listFields: () => [{ id: "f-vname", name: "Name", kind: "text" }],
    connectClay: () => ({ callbackUrl: null, callbackSecret: null, callbackSecretHeader: "x" }),
    connectZero: (p: { workspaceId: string | null }) =>
      state.workspaces > 1 && !p.workspaceId
        ? {
            kind: "chooseWorkspace",
            workspaces: [
              { id: "ws-a", name: "Acme" },
              { id: "ws-b", name: "Beta" },
            ],
          }
        : {
            kind: "connected",
            status: { connected: true, workspaceName: "Beta", lastSyncAt: null, lastError: null },
          },
  }
  const client = new Proxy(
    {},
    {
      get: (_, proc: string) => (payload: unknown) => {
        calls.push({ proc, payload })
        const r = reply[proc]
        return Effect.succeed(r ? r(payload as never) : undefined)
      },
    },
  )
  return {
    makeRuntime: () => ({
      call: (f: (c: unknown) => Effect.Effect<unknown>) => Effect.runPromise(f(client)),
      dispose: async () => undefined,
    }),
  }
})

const { EXIT } = await import("../errors.ts")
const { run } = await import("../index.ts")

const capture = async (argv: ReadonlyArray<string>) => {
  let out = ""
  let err = ""
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out += String(c)
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    err += String(c)
    return true
  })
  const code = await run(argv)
  vi.restoreAllMocks()
  return { code, out, err }
}

const sent = (proc: string) => calls.filter((c) => c.proc === proc).map((c) => c.payload)

describe("integration commands", () => {
  let dir: string
  const saved = { ...process.env }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kahuna-integration-"))
    mkdirSync(path.join(dir, "kahuna"))
    writeFileSync(
      path.join(dir, "kahuna", "config.json"),
      JSON.stringify({ host: "https://kahuna.example.com", cookie: "c" }),
    )
    process.env.XDG_CONFIG_HOME = dir
    process.env.KAHUNA_NO_BROWSER = "1"
    delete process.env.KAHUNA_HOST
    calls.length = 0
    state.workspaces = 1
  })

  afterEach(() => {
    process.env = { ...saved }
    rmSync(dir, { recursive: true, force: true })
  })

  it("names an object by connector.object, object, or id prefix", async () => {
    expect((await capture(["integration", "enable", "zero.company"])).code).toBe(EXIT.ok)
    expect((await capture(["integration", "enable", "deal"])).code).toBe(EXIT.ok)
    expect((await capture(["integration", "disable", "b-event-0004"])).code).toBe(EXIT.ok)
    expect(sent("setSyncEnabled")).toEqual([
      { bindingId: "b-company-0001", enabled: true },
      { bindingId: "b-deal-0002", enabled: true },
      { bindingId: "b-event-0004", enabled: false },
    ])
  })

  it("refuses an ambiguous object and lists whose they are", async () => {
    const { code, err } = await capture(["integration", "sync", "google.calendar.event"])
    expect(code).toBe(EXIT.usage)
    expect(err).toMatch(/matches 2/)
    expect(err).toMatch(/Anna/)
    expect(sent("syncNow")).toEqual([])
  })

  it("maps properties onto a new concept's fields by name, sending field ids", async () => {
    const { code } = await capture([
      "integration",
      "mapping",
      "set",
      "zero.company",
      "--concept",
      "Vendor",
      "--map",
      "name=Name",
      "--map",
      "Domain=website",
      "--match",
      "domain",
    ])
    expect(code).toBe(EXIT.ok)
    // A new concept starts from an empty map: Zero Company's f-zname is gone.
    expect(sent("saveSyncMapping")).toEqual([
      {
        bindingId: "b-company-0001",
        conceptId: "c-vendor",
        fieldMap: { "f-vname": "name", "f-web": "domain" },
        matchKey: "domain",
      },
    ])
  })

  it("refuses a property the field can't receive, before sending anything", async () => {
    const { code, err } = await capture([
      "integration",
      "mapping",
      "set",
      "zero.company",
      "--map",
      "domain=Name",
    ])
    expect(code).toBe(EXIT.usage)
    expect(err).toMatch(/can't receive "domain"/)
    expect(sent("saveSyncMapping")).toEqual([])
  })

  it("previews instead of saving on --dry-run", async () => {
    await capture(["integration", "mapping", "set", "zero.company", "--dry-run"])
    expect(sent("previewSyncMapping")).toHaveLength(1)
    expect(sent("saveSyncMapping")).toEqual([])
  })

  it("resets only with --yes, saying what goes", async () => {
    const refused = await capture(["integration", "reset", "zero.company"])
    expect(refused.code).toBe(EXIT.usage)
    expect(refused.err).toMatch(/12 record\(s\) deleted, 3 kept/)
    expect(sent("resetSync")).toEqual([])
    expect((await capture(["integration", "reset", "zero.company", "--yes"])).code).toBe(EXIT.ok)
    expect(sent("resetSync")).toEqual([{ bindingId: "b-company-0001" }])
  })

  it("sets mode and scope", async () => {
    await capture(["integration", "update", "deal", "--mode", "two-way", "--scope", "selected"])
    expect(sent("setSyncMode")).toEqual([{ bindingId: "b-deal-0002", mode: "two_way" }])
    expect(sent("setSyncScopeMode")).toEqual([
      { bindingId: "b-deal-0002", mode: "selected", limit: null },
    ])
  })

  it("sets the newest-N scope, and refuses it without a sane --limit", async () => {
    await capture(["integration", "update", "deal", "--scope", "newest", "--limit", "25"])
    expect(sent("setSyncScopeMode")).toEqual([
      { bindingId: "b-deal-0002", mode: "newest", limit: 25 },
    ])
    calls.length = 0
    const bad = await capture([
      "integration",
      "update",
      "deal",
      "--scope",
      "newest",
      "--limit",
      "0",
    ])
    expect(bad.code).toBe(EXIT.usage)
    expect(sent("setSyncScopeMode")).toEqual([])
  })

  it("connects Zero, picking the workspace by name when the key sees several", async () => {
    state.workspaces = 2
    const ask = await capture(["integration", "zero", "connect", "--api-key", "zk"])
    expect(ask.code).toBe(EXIT.usage)
    expect(ask.out).toMatch(/Acme/)
    calls.length = 0
    const ok = await capture([
      "integration",
      "zero",
      "connect",
      "--api-key",
      "zk",
      "--workspace",
      "beta",
    ])
    expect(ok.code).toBe(EXIT.ok)
    expect(sent("connectZero")).toEqual([
      { apiKey: "zk", workspaceId: null },
      { apiKey: "zk", workspaceId: "ws-b" },
    ])
  })

  it("picks remote records by id", async () => {
    await capture(["integration", "record", "remove", "deal", "r1", "r2", "--exclude"])
    expect(sent("setSyncPicks")).toEqual([
      {
        bindingId: "b-deal-0002",
        picks: [
          { externalId: "r1", state: "exclude" },
          { externalId: "r2", state: "exclude" },
        ],
      },
    ])
  })
  it("starts an OAuth connect and prints the consent URL", async () => {
    const slack = await capture(["integration", "slack", "connect", "--me"])
    expect(slack.code).toBe(EXIT.ok)
    expect(slack.out).toMatch(/slack\.com\/oauth/)
    expect(sent("startSlackUserConnect")).toEqual([{}])
    expect(sent("startSlackConnect")).toEqual([])
    await capture(["integration", "google", "connect", "--capability", "calendar.read"])
    expect(sent("startGoogleConnect")).toEqual([{ capabilities: ["calendar.read"] }])
  })

  it("sends only the settings that were named; default clears an override", async () => {
    const { code } = await capture([
      "integration",
      "settings",
      "set",
      "--slack-sync",
      "off",
      "--apollo-cache-days",
      "default",
      "--google-capabilities",
      "calendar.read, calendar.write",
    ])
    expect(code).toBe(EXIT.ok)
    expect(sent("updateIntegrationSettings")).toEqual([
      {
        slackSyncEnabled: false,
        apolloEnrichCacheTtlDays: null,
        capabilities: { google: ["calendar.read", "calendar.write"] },
      },
    ])
    const bad = await capture(["integration", "settings", "set", "--posthog-sync", "maybe"])
    expect(bad.code).toBe(EXIT.usage)
  })

  it("refuses a custom PostHog region without a host, before asking for a key", async () => {
    const { code } = await capture(["integration", "posthog", "connect", "--region", "custom"])
    expect(code).toBe(EXIT.usage)
    expect(sent("connectPosthog")).toEqual([])
  })

  it("maps Clay columns onto the new-row concept's fields by name", async () => {
    const { code } = await capture([
      "integration",
      "clay",
      "connect",
      "--table-webhook",
      "https://api.clay.com/t/1",
      "--new-rows",
      "Vendor",
      "--map",
      "company=name",
    ])
    expect(code).toBe(EXIT.ok)
    expect(sent("connectClay")).toEqual([
      {
        tableWebhookUrl: "https://api.clay.com/t/1",
        apiKey: null,
        newRowConceptId: "c-vendor",
        newRowMapping: { company: "f-vname" },
      },
    ])
  })
})
