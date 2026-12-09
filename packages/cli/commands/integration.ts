import type { SyncBinding, SyncMapping, SyncPickChange } from "@kahunalabs/contract"
import { requireSession } from "../config.ts"
import { CliError, EXIT } from "../errors.ts"
import { requireConfirmation } from "../mutate.ts"
import { note, printOne, printRows } from "../output.ts"
import type { Command, CommandContext } from "../registry.ts"
import { parseKeyValuePairs } from "../resolve.ts"
import { type Api, makeRuntime } from "../transport.ts"
import { readSecret } from "./providers.ts"

/**
 * Integrations: connecting a provider, and setting up what it syncs.
 *
 * One "synced object" is one remote object type of one connection — Zero
 * companies, Linear issues, a member's Google calendar events — syncing into a
 * concept. Nothing is imported until it is enabled. An object is named by its
 * id (or a unique prefix), or `<connector>.<object>` (`zero.company`), or just
 * `<object>` when only one connection has it.
 *
 * Connecting is per provider (`integration zero connect`); everything after
 * that is the same for every provider.
 */

const withApi = async <T>(f: (api: Api) => Promise<T>): Promise<T> => {
  const api = makeRuntime(requireSession())
  try {
    return await f(api)
  } finally {
    await api.dispose()
  }
}

const refOf = (b: SyncBinding) => `${b.connector}.${b.objectType}`
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

/** A synced object by id, id prefix, `<connector>.<object>` or `<object>`. */
export const findBinding = (bindings: ReadonlyArray<SyncBinding>, ref: string): SyncBinding => {
  const r = ref.trim().toLowerCase()
  const exact = bindings.find((b) => b.id === ref)
  if (exact) return exact
  const byRef = bindings.filter((b) => refOf(b).toLowerCase() === r)
  const byType = byRef.length > 0 ? byRef : bindings.filter((b) => b.objectType.toLowerCase() === r)
  const byPrefix =
    byType.length > 0 ? byType : r.length >= 4 ? bindings.filter((b) => b.id.startsWith(r)) : []
  if (byPrefix.length === 1 && byPrefix[0]) return byPrefix[0]
  if (byPrefix.length > 1)
    throw new CliError(
      `"${ref}" matches ${byPrefix.length} synced objects.`,
      EXIT.usage,
      `Name one by id:\n${byPrefix.map((b) => `  ${b.id}  ${refOf(b)}  ${b.ownerName ?? ""}`).join("\n")}`,
    )
  throw new CliError(
    `No synced object "${ref}".`,
    EXIT.notFound,
    "`kahuna integration list` shows them.",
  )
}

const bindingArg = async (api: Api, ctx: CommandContext): Promise<SyncBinding> => {
  const [ref] = ctx.args
  if (!ref) throw new CliError("Which synced object? (e.g. zero.company)", EXIT.usage)
  return findBinding(await api.call((c) => c.listSyncBindings({})), ref)
}

const ago = (iso: string | null): string => {
  if (!iso) return "never"
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  if (s < 90) return `${s}s ago`
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 129600) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

const bindingRow = (b: SyncBinding) => ({
  object: refOf(b),
  enabled: b.enabled ? "yes" : "no",
  concept: b.conceptName ?? (b.conceptId ? b.conceptId : "(not set)"),
  mode: b.mode === "two_way" ? "two-way" : "one-way",
  owner: b.ownerName ?? "",
  synced: b.resetting ? "resetting" : ago(b.lastSyncAt),
  pending: b.pendingRecords || "",
  conflicts: b.openConflicts || "",
  error: b.lastError ?? "",
  id: b.id,
})

/** A mapping's target concept (`default` = the connector's own), by id or name. */
const targetConcept = (mapping: SyncMapping, ref: string | undefined) => {
  if (ref === undefined) return mapping.conceptId
  const r = ref.trim().toLowerCase()
  if (r === "default" || r === mapping.defaultConceptName.toLowerCase()) {
    // The connector's own concept, when it exists, is also listed by id; null
    // keeps "follow the connector default" without pinning that id.
    return null
  }
  const hit =
    mapping.concepts.find((c) => c.id === ref) ??
    mapping.concepts.find((c) => c.name.toLowerCase() === r)
  if (!hit)
    throw new CliError(
      `"${ref}" is not a concept this object can be imported into.`,
      EXIT.usage,
      `Choose one of: default, ${mapping.concepts.map((c) => c.name).join(", ")}`,
    )
  return hit.id
}

/** The concept a mapping lands in (null = the connector's own). */
const conceptOf = (mapping: SyncMapping, conceptId: string | null) =>
  mapping.concepts.find((c) => c.id === conceptId) ??
  mapping.concepts.find((c) => c.name === mapping.defaultConceptName)

const sourceKey = (mapping: SyncMapping, ref: string): string => {
  const r = ref.trim().toLowerCase()
  const hit =
    mapping.source.find((s) => s.key === ref) ??
    mapping.source.find((s) => s.key.toLowerCase() === r || s.name.toLowerCase() === r)
  if (!hit)
    throw new CliError(
      `"${ref}" is not a property of ${mapping.connectorLabel} ${mapping.objectType}.`,
      EXIT.usage,
      `Properties: ${mapping.source.map((s) => s.key).join(", ")}`,
    )
  return hit.key
}

/**
 * The mapping `integration mapping set` would save: the current one, with the
 * flags applied. A new target concept starts from an empty field map.
 */
export const mappingFromFlags = (
  mapping: SyncMapping,
  flags: CommandContext["flags"],
): { conceptId: string | null; fieldMap: Record<string, string>; matchKey: string | null } => {
  const conceptId = targetConcept(mapping, str(flags.concept))
  const concept = conceptOf(mapping, conceptId)
  const fields = concept?.fields ?? []
  const field = (ref: string) => {
    const r = ref.trim().toLowerCase()
    const hit = fields.find((f) => f.id === ref) ?? fields.find((f) => f.name.toLowerCase() === r)
    if (!hit)
      throw new CliError(
        `"${ref}" is not a field of ${concept?.name ?? "that concept"}.`,
        EXIT.usage,
        `Fields: ${fields.map((f) => f.name).join(", ")}`,
      )
    return hit
  }
  const fieldMap: Record<string, string> =
    conceptId === mapping.conceptId ? { ...mapping.fieldMap } : {}
  for (const [prop, target] of parseKeyValuePairs(flags.map, "--map <property>=<field>")) {
    const key = sourceKey(mapping, prop)
    const f = field(target)
    if (!f.accepts.includes(key))
      throw new CliError(`${f.name} (${f.kind}) can't receive "${key}".`, EXIT.usage)
    fieldMap[f.id] = key
  }
  const unmap = flags.unmap === undefined ? [] : [flags.unmap].flat()
  for (const target of unmap) delete fieldMap[field(String(target)).id]
  const match = str(flags.match)
  const matchKey =
    match === undefined
      ? conceptId === mapping.conceptId
        ? mapping.matchKey
        : null
      : match === "none"
        ? null
        : sourceKey(mapping, match)
  return { conceptId, fieldMap, matchKey }
}

const printMapping = (ctx: CommandContext, mapping: SyncMapping) => {
  if (ctx.format === "json") {
    printOne("json", mapping)
    return
  }
  const concept = conceptOf(mapping, mapping.conceptId)
  note(
    `${mapping.connectorLabel} ${mapping.objectType} → ${concept?.name ?? mapping.defaultConceptName}` +
      `${mapping.conceptId ? "" : " (default)"}${mapping.configured ? "" : " — not set up yet"}` +
      `; match on: ${mapping.matchKey ?? "nothing"}`,
  )
  const used = new Set(Object.values(mapping.fieldMap))
  printRows(
    ctx.format,
    (concept?.fields ?? []).map((f) => ({
      field: f.name,
      kind: f.kind,
      required: f.required ? "yes" : "",
      property: mapping.fieldMap[f.id] ?? "",
    })),
    ["field", "kind", "required", "property"],
  )
  const unused = mapping.source.filter((s) => !used.has(s.key)).map((s) => s.key)
  if (unused.length > 0) note(`Unmapped properties: ${unused.join(", ")}`)
}

export const integrationCommands: ReadonlyArray<Command> = [
  // ── per provider ────────────────────────────────────────────────────────────
  {
    path: "integration zero get",
    summary: "Show the Zero connection",
    usage: "integration zero get [--json]",
    run: async (ctx) => {
      await withApi(async (api) => {
        const s = await api.call((c) => c.getZeroStatus({}))
        printOne(ctx.format, {
          connected: s.connected ? "yes" : "no",
          workspace: s.workspaceName ?? "",
          lastSync: s.connected ? ago(s.lastSyncAt) : "",
          error: s.lastError ?? "",
        })
      })
    },
  },
  {
    path: "integration zero connect",
    summary: "Connect Zero with an API key (admin)",
    usage: "integration zero connect [--api-key <key>|-] [--workspace <id|name>]",
    help: `The key is read from --api-key, from stdin with \`--api-key -\` (or any pipe),
or asked for without echo. A key that sees several workspaces needs --workspace.
Connecting creates the synced objects (company, contact, deal) switched OFF:
enable each with \`kahuna integration enable zero.company\`.`,
    options: { "api-key": { type: "string" }, workspace: { type: "string" } },
    run: async (ctx) => {
      const key = await readSecret(ctx.flags["api-key"], "Zero API key")
      if (!key) throw new CliError("An API key is required.", EXIT.usage)
      const wanted = str(ctx.flags.workspace)
      await withApi(async (api) => {
        if (ctx.flags["dry-run"]) {
          note("Would connect Zero.")
          return
        }
        let result = await api.call((c) => c.connectZero({ apiKey: key, workspaceId: null }))
        if (result.kind === "chooseWorkspace" && wanted) {
          const w = wanted.toLowerCase()
          const hit =
            result.workspaces.find((x) => x.id === wanted) ??
            result.workspaces.find((x) => x.name.toLowerCase() === w)
          if (!hit) throw new CliError(`No Zero workspace "${wanted}".`, EXIT.notFound)
          result = await api.call((c) => c.connectZero({ apiKey: key, workspaceId: hit.id }))
        }
        if (result.kind === "chooseWorkspace") {
          printRows(ctx.format, [...result.workspaces], ["name", "id"])
          throw new CliError(
            "This key sees several Zero workspaces.",
            EXIT.usage,
            "Pick one with --workspace <id|name>.",
          )
        }
        note(`Connected Zero workspace "${result.status.workspaceName ?? ""}".`)
        note("Nothing syncs yet: `kahuna integration list`, then `integration enable <object>`.")
      })
    },
  },
  {
    path: "integration zero disconnect",
    summary: "Disconnect Zero (admin); imported records stay",
    usage: "integration zero disconnect",
    run: async (ctx) => {
      await withApi(async (api) => {
        if (ctx.flags["dry-run"]) {
          note("Would disconnect Zero.")
          return
        }
        await api.call((c) => c.disconnectZero({}))
        note("Disconnected Zero.")
      })
    },
  },

  // ── synced objects ──────────────────────────────────────────────────────────
  {
    path: "integration list",
    summary: "List synced objects (all for an admin, else your own)",
    usage: "integration list [--json]",
    run: async (ctx) => {
      await withApi(async (api) => {
        const bindings = await api.call((c) => c.listSyncBindings({}))
        if (ctx.format === "json") {
          printRows("json", bindings)
          return
        }
        printRows(ctx.format, bindings.map(bindingRow), [
          "object",
          "enabled",
          "concept",
          "mode",
          "owner",
          "synced",
          "pending",
          "conflicts",
          "error",
          "id",
        ])
      })
    },
  },
  {
    path: "integration get",
    summary: "Show one synced object: status, mapping target and scope",
    usage: "integration get <object> [--json]",
    run: async (ctx) => {
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        const scope = await api.call((c) => c.getSyncScope({ bindingId: b.id }))
        if (ctx.format === "json") {
          printOne("json", { ...b, scope })
          return
        }
        printOne(ctx.format, {
          ...bindingRow(b),
          canTwoWay: b.canTwoWay ? "yes" : "no",
          scope: scope.mode,
          imported: scope.imported,
          picked: scope.picks.filter((p) => p.included).length,
          excluded: scope.picks.filter((p) => !p.included).length,
        })
      })
    },
  },
  {
    path: "integration enable",
    summary: "Start syncing an object",
    usage: "integration enable <object>",
    help: "Until a target concept is chosen (`integration mapping set`), it lands in the connector's own concept.",
    run: async (ctx) => setEnabled(ctx, true),
  },
  {
    path: "integration disable",
    summary: "Stop syncing an object; what it imported stays",
    usage: "integration disable <object>",
    run: async (ctx) => setEnabled(ctx, false),
  },
  {
    path: "integration update",
    summary: "Change an object's sync mode or records scope",
    usage:
      "integration update <object> [--mode one-way|two-way] [--scope all|selected|newest] [--limit N]",
    help: `--mode two-way pushes edits made here back to the provider (where it can).
--scope selected imports only the records you pick (\`integration record add\`).
--scope newest --limit N keeps the N most recently updated in sync; one that
  drops out stays as it is and stops updating.`,
    options: { mode: { type: "string" }, scope: { type: "string" }, limit: { type: "string" } },
    run: async (ctx) => {
      const mode = str(ctx.flags.mode)?.replace("-", "_")
      const scope = str(ctx.flags.scope)
      if (mode === undefined && scope === undefined)
        throw new CliError("Nothing to change.", EXIT.usage, "Pass --mode and/or --scope.")
      if (mode !== undefined && mode !== "one_way" && mode !== "two_way")
        throw new CliError("--mode is one-way or two-way.", EXIT.usage)
      if (scope !== undefined && scope !== "all" && scope !== "selected" && scope !== "newest")
        throw new CliError("--scope is all, selected or newest.", EXIT.usage)
      const limit = str(ctx.flags.limit) === undefined ? undefined : Number(ctx.flags.limit)
      if (scope === "newest" && (limit === undefined || !Number.isInteger(limit) || limit < 1))
        throw new CliError("--scope newest needs --limit N (a whole number).", EXIT.usage)
      if (limit !== undefined && scope !== "newest")
        throw new CliError("--limit goes with --scope newest.", EXIT.usage)
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        if (ctx.flags["dry-run"]) {
          note(`Would update ${refOf(b)}.`)
          return
        }
        if (mode) await api.call((c) => c.setSyncMode({ bindingId: b.id, mode }))
        if (scope)
          await api.call((c) =>
            c.setSyncScopeMode({ bindingId: b.id, mode: scope, limit: limit ?? null }),
          )
        note(`Updated ${refOf(b)}.`)
      })
    },
  },
  {
    path: "integration sync",
    summary: "Pull an object now (queued)",
    usage: "integration sync <object>",
    run: async (ctx) => {
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        if (ctx.flags["dry-run"]) {
          note(`Would sync ${refOf(b)}.`)
          return
        }
        await api.call((c) => c.syncNow({ bindingId: b.id }))
        note(`Queued a sync of ${refOf(b)}.`)
      })
    },
  },
  {
    path: "integration reset",
    summary: "Switch an object off and DELETE what it imported",
    usage: "integration reset <object> --yes",
    help: "Records edited here, or linked to existing ones, are kept (unlinked). --dry-run shows the counts.",
    run: async (ctx) => {
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        const preview = await api.call((c) => c.getSyncResetPreview({ bindingId: b.id }))
        const what = `${preview.purge} record(s) deleted, ${preview.keep} kept`
        if (ctx.flags["dry-run"]) {
          note(`Would reset ${refOf(b)}: ${what}.`)
          return
        }
        requireConfirmation(ctx.flags, `reset ${refOf(b)} (${what})`)
        await api.call((c) => c.resetSync({ bindingId: b.id }))
        note(`Resetting ${refOf(b)}: ${what}.`)
      })
    },
  },

  // ── where it lands ──────────────────────────────────────────────────────────
  {
    path: "integration mapping get",
    summary: "Show which concept an object lands in, field by field",
    usage: "integration mapping get <object> [--json]",
    run: async (ctx) => {
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        printMapping(ctx, await api.call((c) => c.getSyncMapping({ bindingId: b.id })))
      })
    },
  },
  {
    path: "integration mapping set",
    summary: "Choose the concept an object lands in and map its properties",
    usage:
      "integration mapping set <object> [--concept <name|default>] [--map <property>=<field>]... [--unmap <field>]... [--match <property>|none]",
    help: `Starts from the current mapping; a new --concept starts from an empty one.
--match links existing records whose field holds the same value instead of
duplicating them. --dry-run shows a few remote records as they would land.
Pointing an object at one of the org's own concepts needs an admin.`,
    options: {
      concept: { type: "string" },
      map: { type: "string", multiple: true },
      unmap: { type: "string", multiple: true },
      match: { type: "string" },
    },
    run: async (ctx) => {
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        const mapping = await api.call((c) => c.getSyncMapping({ bindingId: b.id }))
        const input = mappingFromFlags(mapping, ctx.flags)
        if (ctx.flags["dry-run"]) {
          const rows = await api.call((c) => c.previewSyncMapping({ bindingId: b.id, ...input }))
          printRows(
            ctx.format,
            rows.map((r) => ({
              record: r.label,
              ...Object.fromEntries(r.values.map((v) => [v.field, v.value])),
              links: r.matches ?? (r.linked ? "(already linked)" : ""),
            })),
          )
          note(`Would save this mapping for ${refOf(b)} (${rows.length} sample record(s)).`)
          return
        }
        await api.call((c) => c.saveSyncMapping({ bindingId: b.id, ...input }))
        note(`Saved the mapping of ${refOf(b)}.`)
      })
    },
  },

  // ── which remote records ────────────────────────────────────────────────────
  {
    path: "integration record list",
    summary: "Browse an object's remote records and whether each is picked",
    usage: "integration record list <object> [--search <text>] [--page <cursor>]",
    options: { search: { type: "string" }, page: { type: "string" } },
    run: async (ctx) => {
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        const res = await api.call((c) =>
          c.browseSyncRemote({
            bindingId: b.id,
            search: str(ctx.flags.search) ?? null,
            page: str(ctx.flags.page) ?? null,
          }),
        )
        printRows(
          ctx.format,
          res.items.map((i) => ({
            record: i.label,
            detail: i.detail ?? "",
            picked: i.pick === true ? "included" : i.pick === false ? "excluded" : "",
            imported: i.linked ? "yes" : "",
            updated: i.updatedAt ?? "",
            id: i.externalId,
          })),
          ["record", "detail", "picked", "imported", "updated", "id"],
        )
        if (res.nextPage) note(`More: --page ${res.nextPage}`)
      })
    },
  },
  {
    path: "integration record add",
    summary: "Pick remote records to import (by remote id)",
    usage: "integration record add <object> <remote-id>... | --next <n>",
    help: "--next <n> picks the n newest remote records not yet picked.",
    options: { next: { type: "string" } },
    run: async (ctx) => {
      const next = str(ctx.flags.next)
      await withApi(async (api) => {
        const b = await bindingArg(api, ctx)
        if (next !== undefined) {
          const count = Number(next)
          if (!Number.isInteger(count) || count < 1)
            throw new CliError("--next takes a positive whole number.", EXIT.usage)
          if (ctx.flags["dry-run"]) {
            note(`Would pick the ${count} newest records of ${refOf(b)}.`)
            return
          }
          const r = await api.call((c) => c.includeNextSync({ bindingId: b.id, count }))
          note(`Picked ${r.added} record(s).`)
          return
        }
        await pick(api, ctx, b, "include")
      })
    },
  },
  {
    path: "integration record remove",
    summary: "Unpick remote records, or --exclude them for good",
    usage: "integration record remove <object> <remote-id>... [--exclude]",
    help: "Without --exclude a record follows the scope again; --exclude never syncs it.",
    options: { exclude: { type: "boolean" } },
    run: async (ctx) =>
      withApi(async (api) =>
        pick(api, ctx, await bindingArg(api, ctx), ctx.flags.exclude ? "exclude" : "clear"),
      ),
  },

  // ── when it goes wrong ──────────────────────────────────────────────────────
  {
    path: "integration conflict list",
    summary: "Open sync conflicts (admin)",
    usage: "integration conflict list [--json]",
    run: async (ctx) => {
      await withApi(async (api) => {
        const conflicts = await api.call((c) => c.listSyncConflicts({}))
        if (ctx.format === "json") {
          printRows("json", conflicts)
          return
        }
        printRows(
          ctx.format,
          conflicts.map((c) => ({
            record: c.recordTitle ?? c.recordId,
            concept: c.conceptName ?? "",
            field: c.kind === "deleted" ? "(deleted upstream)" : (c.fieldName ?? ""),
            local: c.localValue,
            remote: c.remoteValue,
            connector: c.connector,
            id: c.id,
          })),
          ["record", "concept", "field", "local", "remote", "connector", "id"],
        )
      })
    },
  },
  {
    path: "integration conflict resolve",
    summary: "Settle a conflict: keep the local or the remote value",
    usage: "integration conflict resolve <id> --keep local|remote",
    options: { keep: { type: "string" } },
    run: async (ctx) => {
      const [id] = ctx.args
      const keep = str(ctx.flags.keep)
      if (!id) throw new CliError("Which conflict?", EXIT.usage)
      if (keep !== "local" && keep !== "remote")
        throw new CliError("--keep is local or remote.", EXIT.usage)
      await withApi(async (api) => {
        if (ctx.flags["dry-run"]) {
          note(`Would keep the ${keep} value.`)
          return
        }
        await api.call((c) => c.resolveSyncConflict({ id, keep }))
        note(`Kept the ${keep} value.`)
      })
    },
  },
  {
    path: "integration job list",
    summary: "Sync jobs that gave up (admin)",
    usage: "integration job list [--json]",
    run: async (ctx) => {
      await withApi(async (api) => {
        const jobs = await api.call((c) => c.listFailedSyncJobs({}))
        printRows(
          ctx.format,
          jobs.map((j) => ({
            id: j.id,
            kind: j.kind,
            attempts: j.attempts,
            failed: j.finishedAt ?? "",
            error: j.lastError ?? "",
          })),
          ["id", "kind", "attempts", "failed", "error"],
        )
      })
    },
  },
  {
    path: "integration job retry",
    summary: "Re-queue a failed sync job (admin)",
    usage: "integration job retry <id>",
    run: async (ctx) => {
      const id = Number(ctx.args[0])
      if (!Number.isSafeInteger(id)) throw new CliError("Which job? (a number)", EXIT.usage)
      await withApi(async (api) => {
        if (ctx.flags["dry-run"]) {
          note(`Would retry job ${id}.`)
          return
        }
        await api.call((c) => c.retrySyncJob({ id }))
        note(`Re-queued job ${id}.`)
      })
    },
  },
]

const setEnabled = async (ctx: CommandContext, enabled: boolean) => {
  await withApi(async (api) => {
    const b = await bindingArg(api, ctx)
    if (ctx.flags["dry-run"]) {
      note(`Would ${enabled ? "enable" : "disable"} ${refOf(b)}.`)
      return
    }
    await api.call((c) => c.setSyncEnabled({ bindingId: b.id, enabled }))
    note(
      enabled
        ? `Enabled ${refOf(b)}${b.conceptName ? ` → ${b.conceptName}` : ""}; the first sync is queued.`
        : `Disabled ${refOf(b)}; what it imported stays.`,
    )
  })
}

const pick = async (
  api: Api,
  ctx: CommandContext,
  b: SyncBinding,
  state: SyncPickChange["state"],
) => {
  const ids = ctx.args.slice(1)
  if (ids.length === 0) throw new CliError("Which remote records? (their ids)", EXIT.usage)
  if (ctx.flags["dry-run"]) {
    note(`Would ${state} ${ids.length} record(s) of ${refOf(b)}.`)
    return
  }
  const r = await api.call((c) =>
    c.setSyncPicks({
      bindingId: b.id,
      picks: ids.map((externalId) => ({ externalId, state })),
    }),
  )
  note(`Done: ${r.fetched} fetched, ${r.released} released.`)
}
