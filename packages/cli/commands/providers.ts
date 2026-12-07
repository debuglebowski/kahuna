import type { IntegrationSettingsPatch, PosthogRegion } from "@kahunalabs/contract"
import { requireSession } from "../config.ts"
import { CliError, EXIT } from "../errors.ts"
import { openBrowser } from "../open-browser.ts"
import { note, printOne, printRows } from "../output.ts"
import type { Command, CommandContext } from "../registry.ts"
import { conceptContext, findField, parseKeyValuePairs } from "../resolve.ts"
import { type Api, makeRuntime } from "../transport.ts"
import { prompt } from "./auth.ts"

/**
 * Connecting each provider other than Zero (integration.ts). Key-based ones
 * (Linear, PostHog, Apollo, Clay) connect in one call; OAuth ones (Google,
 * Slack) print a consent URL and open it — finish it in a browser signed in to
 * Kahuna as the same user, because the callback checks it is them.
 */

const withApi = async <T>(f: (api: Api) => Promise<T>): Promise<T> => {
  const api = makeRuntime(requireSession())
  try {
    return await f(api)
  } finally {
    await api.dispose()
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const yes = (b: boolean) => (b ? "yes" : "no")
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "")

/** A secret: the flag, `-` (or any pipe) for stdin, or a hidden prompt. */
export const readSecret = async (flag: unknown, label: string): Promise<string> => {
  if (typeof flag === "string" && flag !== "-") return flag
  if (flag === "-" || !process.stdin.isTTY) {
    let text = ""
    for await (const chunk of process.stdin) text += String(chunk)
    return text.trim()
  }
  return prompt(`${label}: `, true)
}

const required = async (flag: unknown, label: string): Promise<string> => {
  const v = await readSecret(flag, label)
  if (!v) throw new CliError(`${label} is required.`, EXIT.usage)
  return v
}

const dryRun = (ctx: CommandContext, what: string): boolean => {
  if (!ctx.flags["dry-run"]) return false
  note(`Would ${what}.`)
  return true
}

/** Show the consent URL and open it. */
const sendToConsent = (url: string) => {
  process.stdout.write(`${url}\n`)
  openBrowser(url)
  note("Finish in a browser signed in to Kahuna as the same user as this CLI.")
}

const API_KEY_HELP = `The key is read from --api-key, from stdin with \`--api-key -\` (or any pipe),
or asked for without echo.`

/** `get` + `disconnect` for one provider; `connect` differs per provider. */
const lifecycle = (
  name: string,
  label: string,
  get: (api: Api) => Promise<Record<string, unknown>>,
  disconnect: (api: Api) => Promise<void>,
  disconnectNote = "imported records stay",
): Command[] => [
  {
    path: `integration ${name} get`,
    summary: `Show the ${label} connection`,
    usage: `integration ${name} get [--json]`,
    run: async (ctx) => withApi(async (api) => printOne(ctx.format, await get(api))),
  },
  {
    path: `integration ${name} disconnect`,
    summary: `Disconnect ${label} (admin); ${disconnectNote}`,
    usage: `integration ${name} disconnect`,
    run: async (ctx) => {
      if (dryRun(ctx, `disconnect ${label}`)) return
      await withApi(disconnect)
      note(`Disconnected ${label}.`)
    },
  },
]

// ── settings flags ───────────────────────────────────────────────────────────

const BOOLEAN_SETTINGS = {
  "google-watch": "googleWatchEnabled",
  "slack-sync": "slackSyncEnabled",
  "posthog-sync": "posthogSyncEnabled",
  "apollo-cache": "apolloEnrichCacheEnabled",
} as const
const NUMBER_SETTINGS = {
  "apollo-cache-days": "apolloEnrichCacheTtlDays",
  "analytics-cache-ms": "analyticsCacheTtlMs",
} as const

const onOff = (flag: string, v: string): boolean | null => {
  const s = v.toLowerCase()
  if (s === "default") return null
  if (["on", "true", "yes", "1"].includes(s)) return true
  if (["off", "false", "no", "0"].includes(s)) return false
  throw new CliError(`--${flag} takes on, off or default.`, EXIT.usage)
}

const count = (flag: string, v: string): number | null => {
  if (v.toLowerCase() === "default") return null
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0)
    throw new CliError(`--${flag} takes a whole number or default.`, EXIT.usage)
  return n
}

const capabilityList = (v: string): ReadonlyArray<string> | null =>
  v.toLowerCase() === "default"
    ? null
    : v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)

/** The settings patch the flags ask for — only keys that were passed. */
export const settingsPatch = (flags: Record<string, unknown>): IntegrationSettingsPatch => {
  const patch: Record<string, unknown> = {}
  for (const [flag, key] of Object.entries(BOOLEAN_SETTINGS)) {
    const v = str(flags[flag])
    if (v !== undefined) patch[key] = onOff(flag, v)
  }
  for (const [flag, key] of Object.entries(NUMBER_SETTINGS)) {
    const v = str(flags[flag])
    if (v !== undefined) patch[key] = count(flag, v)
  }
  const capabilities: Record<string, ReadonlyArray<string> | null> = {}
  const google = str(flags["google-capabilities"])
  const slack = str(flags["slack-capabilities"])
  if (google !== undefined) capabilities.google = capabilityList(google)
  if (slack !== undefined) capabilities.slack = capabilityList(slack)
  if (Object.keys(capabilities).length > 0) patch.capabilities = capabilities
  return patch as IntegrationSettingsPatch
}

const settingsOptions = Object.fromEntries(
  [
    ...Object.keys(BOOLEAN_SETTINGS),
    ...Object.keys(NUMBER_SETTINGS),
    "google-capabilities",
    "slack-capabilities",
  ].map((k) => [k, { type: "string" as const }]),
)

// ── commands ─────────────────────────────────────────────────────────────────

export const providerCommands: ReadonlyArray<Command> = [
  // Linear
  ...lifecycle(
    "linear",
    "Linear",
    async (api) => {
      const s = await api.call((c) => c.getLinearStatus({}))
      return {
        connected: yes(s.connected),
        account: s.viewerName ?? "",
        lastSync: when(s.lastSyncAt),
        webhookUrl: s.webhookUrl ?? "",
        webhookSigned: yes(s.webhookConfigured),
        error: s.lastError ?? "",
      }
    },
    (api) => api.call((c) => c.disconnectLinear({})),
  ),
  {
    path: "integration linear connect",
    summary: "Connect Linear with an API key (admin)",
    usage: "integration linear connect [--api-key <key>|-] [--webhook-secret <secret>]",
    help: `${API_KEY_HELP}
--webhook-secret is Linear's webhook signing secret; without it inbound
webhooks are refused and changes arrive on the next poll instead.`,
    options: { "api-key": { type: "string" }, "webhook-secret": { type: "string" } },
    run: async (ctx) => {
      const apiKey = await required(ctx.flags["api-key"], "Linear API key")
      const webhookSecret = str(ctx.flags["webhook-secret"])
      if (dryRun(ctx, "connect Linear")) return
      await withApi(async (api) => {
        const s = await api.call((c) =>
          c.connectLinear(webhookSecret ? { apiKey, webhookSecret } : { apiKey }),
        )
        note(`Connected Linear as ${s.viewerName ?? "the key's user"}.`)
        if (s.webhookUrl) note(`Webhook URL for Linear: ${s.webhookUrl}`)
      })
    },
  },

  // PostHog
  ...lifecycle(
    "posthog",
    "PostHog",
    async (api) => {
      const s = await api.call((c) => c.getPosthogStatus({}))
      return {
        connected: yes(s.connected),
        project: s.projectName ?? s.projectId ?? "",
        host: s.host ?? "",
        lastSync: when(s.lastSyncAt),
        webhookUrl: s.webhookUrl ?? "",
        webhookHeader: s.webhookToken ? `${s.webhookTokenHeader}: ${s.webhookToken}` : "",
        error: s.lastError ?? "",
      }
    },
    (api) => api.call((c) => c.disconnectPosthog({})),
  ),
  {
    path: "integration posthog connect",
    summary: "Connect PostHog with a personal API key (admin)",
    usage:
      "integration posthog connect [--api-key <key>|-] [--region us|eu|custom] [--host <https-origin>] [--project <id>]",
    help: `${API_KEY_HELP}
--region defaults to us; custom (self-hosted) needs --host. Without --project
the key's first project is used.`,
    options: {
      "api-key": { type: "string" },
      region: { type: "string" },
      host: { type: "string" },
      project: { type: "string" },
    },
    run: async (ctx) => {
      const region = (str(ctx.flags.region) ?? "us").toLowerCase()
      if (region !== "us" && region !== "eu" && region !== "custom")
        throw new CliError("--region takes us, eu or custom.", EXIT.usage)
      const host = str(ctx.flags.host)
      if (region === "custom" && !host)
        throw new CliError("--region custom needs --host.", EXIT.usage)
      const apiKey = await required(ctx.flags["api-key"], "PostHog API key")
      if (dryRun(ctx, "connect PostHog")) return
      await withApi(async (api) => {
        const s = await api.call((c) =>
          c.connectPosthog({
            apiKey,
            region: region as PosthogRegion,
            host: host ?? null,
            projectId: str(ctx.flags.project) ?? null,
          }),
        )
        note(`Connected PostHog project "${s.projectName ?? s.projectId ?? ""}".`)
      })
    },
  },

  // Apollo
  ...lifecycle(
    "apollo",
    "Apollo",
    async (api) => {
      const s = await api.call((c) => c.getApolloStatus({}))
      return {
        connected: yes(s.connected),
        validated: when(s.lastValidatedAt),
        enrichmentFields: s.enrichmentFields.length,
        error: s.lastError ?? "",
      }
    },
    (api) => api.call((c) => c.disconnectApollo({})),
    "cached enrichment data is dropped",
  ),
  {
    path: "integration apollo connect",
    summary: "Connect Apollo with an API key (admin)",
    usage: "integration apollo connect [--api-key <key>|-]",
    help: API_KEY_HELP,
    options: { "api-key": { type: "string" } },
    run: async (ctx) => {
      const apiKey = await required(ctx.flags["api-key"], "Apollo API key")
      if (dryRun(ctx, "connect Apollo")) return
      await withApi(async (api) => {
        await api.call((c) => c.connectApollo({ apiKey }))
        note("Connected Apollo.")
      })
    },
  },

  // Clay
  ...lifecycle(
    "clay",
    "Clay",
    async (api) => {
      const s = await api.call((c) => c.getClayStatus({}))
      return {
        connected: yes(s.connected),
        callbackUrl: s.callbackUrl ?? "",
        callbackHeader: s.callbackSecret ? `${s.callbackSecretHeader}: ${s.callbackSecret}` : "",
        tableWebhook: yes(s.hasTableWebhook),
        apiKey: yes(s.hasApiKey),
        newRows: s.newRowConceptId ?? "",
        validated: when(s.lastValidatedAt),
        error: s.lastError ?? "",
      }
    },
    (api) => api.call((c) => c.disconnectClay({})),
  ),
  {
    path: "integration clay connect",
    summary: "Connect a Clay table (admin)",
    usage:
      "integration clay connect --table-webhook <url> [--api-key <key>] [--new-rows <concept>] [--map <clay-column>=<field>]...",
    help: `--table-webhook is the Clay table's webhook URL; records are sent there.
Enriched rows come back on the callback URL that \`integration clay get\` shows.
--new-rows <concept> creates a record there for a row Clay sends that Kahuna
didn't; --map says which Clay column fills which field of that concept.`,
    options: {
      "table-webhook": { type: "string" },
      "api-key": { type: "string" },
      "new-rows": { type: "string" },
      map: { type: "string", multiple: true },
    },
    run: async (ctx) => {
      const tableWebhookUrl = str(ctx.flags["table-webhook"])
      if (!tableWebhookUrl) throw new CliError("--table-webhook is required.", EXIT.usage)
      const pairs = parseKeyValuePairs(ctx.flags.map, "<clay-column>=<field>")
      const conceptRef = str(ctx.flags["new-rows"])
      if (pairs.length > 0 && !conceptRef)
        throw new CliError("--map needs --new-rows <concept>.", EXIT.usage)
      await withApi(async (api) => {
        let newRowConceptId: string | null = null
        const newRowMapping: Record<string, string> = {}
        if (conceptRef) {
          const { concept, fields } = await conceptContext(api, conceptRef)
          newRowConceptId = concept.id
          for (const [column, field] of pairs) newRowMapping[column] = findField(fields, field).id
        }
        if (dryRun(ctx, "connect Clay")) return
        const s = await api.call((c) =>
          c.connectClay({
            tableWebhookUrl,
            apiKey: str(ctx.flags["api-key"]) ?? null,
            newRowConceptId,
            newRowMapping,
          }),
        )
        note("Connected Clay.")
        if (s.callbackUrl) note(`Callback URL for Clay: ${s.callbackUrl}`)
        if (s.callbackSecret) note(`Send header ${s.callbackSecretHeader}: ${s.callbackSecret}`)
      })
    },
  },

  // Google — per user
  {
    path: "integration google get",
    summary: "Show your Google connection",
    usage: "integration google get [--json]",
    run: async (ctx) =>
      withApi(async (api) => {
        const s = await api.call((c) => c.getGoogleStatus({}))
        printOne(ctx.format, {
          configured: yes(s.configured),
          connected: yes(s.connected),
          account: s.email ?? "",
          scopes: s.scopes.join(" "),
          lastSync: when(s.lastSyncAt),
          calendarWatch: when(s.calendarWatchExpiresAt),
          error: s.lastError ?? "",
        })
      }),
  },
  {
    path: "integration google connect",
    summary: "Connect your Google account (opens the browser)",
    usage: "integration google connect [--capability <id>]...",
    help: `Asks for every capability the org enabled (\`integration settings get\`),
or only the ones named with --capability.`,
    options: { capability: { type: "string", multiple: true } },
    run: async (ctx) => {
      const raw = ctx.flags.capability
      const capabilities = raw === undefined ? [] : (Array.isArray(raw) ? raw : [raw]).map(String)
      if (dryRun(ctx, "start a Google connect")) return
      await withApi(async (api) => {
        const { url } = await api.call((c) => c.startGoogleConnect({ capabilities }))
        sendToConsent(url)
      })
    },
  },
  {
    path: "integration google disconnect",
    summary: "Disconnect your Google account",
    usage: "integration google disconnect",
    run: async (ctx) => {
      if (dryRun(ctx, "disconnect your Google account")) return
      await withApi((api) => api.call((c) => c.disconnectGoogle({})))
      note("Disconnected Google.")
    },
  },

  // Slack — an org bot (admin) plus each member's own user token (--me)
  {
    path: "integration slack get",
    summary: "Show the Slack workspace and your own Slack connection",
    usage: "integration slack get [--json]",
    run: async (ctx) =>
      withApi(async (api) => {
        const s = await api.call((c) => c.getSlackStatus({}))
        printOne(ctx.format, {
          configured: yes(s.configured),
          connected: yes(s.connected),
          workspace: s.teamName ?? "",
          scopes: s.scopes.join(" "),
          lastSync: when(s.lastSyncAt),
          eventsUrl: s.eventsUrl ?? "",
          commandsUrl: s.commandsUrl ?? "",
          interactivityUrl: s.interactivityUrl ?? "",
          you: s.user.connected ? (s.user.slackUserName ?? "connected") : "not connected",
          error: s.lastError ?? "",
        })
      }),
  },
  {
    path: "integration slack connect",
    summary: "Install Slack in the workspace (admin), or connect your own account with --me",
    usage: "integration slack connect [--me]",
    help: `Without --me: the workspace bot install, admin only.
With --me: your own Slack account, so Kahuna can act as you (needs the bot first).
Either opens the browser.`,
    options: { me: { type: "boolean" } },
    run: async (ctx) => {
      const me = Boolean(ctx.flags.me)
      if (dryRun(ctx, me ? "connect your Slack account" : "start the Slack install")) return
      await withApi(async (api) => {
        const { url } = await api.call((c) =>
          me ? c.startSlackUserConnect({}) : c.startSlackConnect({}),
        )
        sendToConsent(url)
      })
    },
  },
  {
    path: "integration slack disconnect",
    summary: "Disconnect Slack (admin; every member's token too), or only yours with --me",
    usage: "integration slack disconnect [--me]",
    options: { me: { type: "boolean" } },
    run: async (ctx) => {
      const me = Boolean(ctx.flags.me)
      if (dryRun(ctx, me ? "disconnect your Slack account" : "disconnect Slack")) return
      await withApi((api) =>
        api.call((c) => (me ? c.disconnectSlackUser({}) : c.disconnectSlack({}))),
      )
      note(me ? "Disconnected your Slack account." : "Disconnected Slack.")
    },
  },

  // Per-org settings
  {
    path: "integration settings get",
    summary: "Show the org's integration settings and capabilities",
    usage: "integration settings get [--json]",
    run: async (ctx) =>
      withApi(async (api) => {
        const s = await api.call((c) => c.getIntegrationSettings({}))
        if (ctx.format === "json") {
          printOne("json", s)
          return
        }
        const rows = [
          ...Object.entries(BOOLEAN_SETTINGS).map(([flag, key]) => ({
            setting: flag,
            value: s.effective[key] ? "on" : "off",
            source: s.overrides[key] === null ? "default" : "org",
          })),
          ...Object.entries(NUMBER_SETTINGS).map(([flag, key]) => ({
            setting: flag,
            value: String(s.effective[key]),
            source: s.overrides[key] === null ? "default" : "org",
          })),
          ...(["google", "slack"] as const).map((k) => ({
            setting: `${k}-capabilities`,
            value: s.capabilities.effective[k].join(","),
            source: s.capabilities.overrides[k] === undefined ? "default" : "org",
          })),
        ]
        printRows(ctx.format, rows, ["setting", "value", "source"])
        const catalog = (["google", "slack"] as const).flatMap((k) =>
          s.capabilities.catalog[k].map((c) => `${k}:${c.id}${c.sensitive ? "*" : ""}`),
        )
        note(`Capabilities (* = sensitive): ${catalog.join(" ")}`)
      }),
  },
  {
    path: "integration settings set",
    summary: "Change integration settings (admin)",
    usage:
      "integration settings set [--google-watch|--slack-sync|--posthog-sync|--apollo-cache on|off|default] [--apollo-cache-days|--analytics-cache-ms <n>|default] [--google-capabilities|--slack-capabilities <id,id>|default]",
    help: `default returns a setting to the server's default. A capability list
replaces that provider's selection; \`integration settings get\` lists the ids.`,
    options: settingsOptions,
    run: async (ctx) => {
      const patch = settingsPatch(ctx.flags)
      if (Object.keys(patch).length === 0)
        throw new CliError(
          "Nothing to change.",
          EXIT.usage,
          "See `kahuna integration settings set --help`.",
        )
      if (dryRun(ctx, `change ${Object.keys(patch).join(", ")}`)) return
      await withApi((api) => api.call((c) => c.updateIntegrationSettings(patch)))
      note("Saved.")
    },
  },
]
