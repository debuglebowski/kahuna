import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Eraser,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  X,
} from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  FilterInput,
  Input,
  Modal,
  Spinner,
} from "../../components/ui"
import { relativeTime } from "../../lib/activity"
import {
  api,
  type FailedSyncJob,
  type FieldKind,
  type SyncBinding,
  type SyncConflict,
  type SyncMapping,
  type SyncPickChange,
  type SyncPreviewRow,
  type SyncRemoteItem,
  type SyncScope,
} from "../../lib/api"
import { cn } from "../../lib/utils"
import { FieldForm, type FieldFormValue } from "./FieldForm"
import { Feedback } from "./parts"
import { useIsAdmin } from "./SettingsLayout"

/**
 * Every connector-synced object of one integration (server/integrations/
 * syncRoutes.ts): where it lands (Fields), which remote records come in
 * (Records), and an explicit "Enable sync" — nothing imports before. Admins see
 * every binding; a member sees their own connection's (their Google calendar).
 * Conflicts and failed jobs are org-wide, so admin-only.
 */
const KEYS = {
  bindings: ["sync", "bindings"],
  conflicts: ["sync", "conflicts"],
  jobs: ["sync", "jobs"],
} as const

const show = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "—"
  if (typeof v === "string") return v
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  return JSON.stringify(v)
}

const ago = (iso: string | null) => (iso ? relativeTime(new Date(iso)) : "never")

/** `connector` picks this integration's bindings (by their sync connector id). */
export function SyncPanel({ connector }: { connector: (id: string) => boolean }) {
  const isAdmin = useIsAdmin().admin
  const bindings = useQuery({
    queryKey: KEYS.bindings,
    queryFn: api.listSyncBindings,
    // A reset finishes in the background: follow it closely.
    refetchInterval: (q) => (q.state.data?.some((b) => b.resetting) ? 2_000 : 15_000),
  })
  if (bindings.isPending || bindings.error) return null
  const mine = bindings.data.filter((b) => connector(b.connector))
  if (mine.length === 0) return null
  const ids = new Set(mine.map((b) => b.id))
  return (
    <div className="space-y-5">
      {mine.map((b) => (
        <ObjectCard key={b.id} binding={b} admin={isAdmin} />
      ))}
      {isAdmin && <ConflictsCard connector={connector} />}
      {isAdmin && <FailedJobsCard bindingIds={ids} />}
    </div>
  )
}

const objectName = (type: string) => type.charAt(0).toUpperCase() + type.slice(1)

/** A remote object's display name, plural: "company" → "Companies". */
const objectPlural = (type: string) => {
  const name = objectName(type)
  return /[^aeiou]y$/i.test(name) ? `${name.slice(0, -1)}ies` : `${name}s`
}

/**
 * One synced object. Until it first syncs it is a guided setup — Destination,
 * Fields, Records, Review — ending in "Enable sync". After that it collapses to
 * a status line; "Edit setup" opens the same steps again.
 */
function ObjectCard({ binding: b, admin }: { binding: SyncBinding; admin: boolean }) {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: ["sync"] })
  const [editing, setEditing] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const started = b.enabled || b.resetting || b.lastSyncAt !== null
  return (
    <Card>
      {editing || !started ? (
        <SetupFlow
          binding={b}
          admin={admin}
          onClose={started ? () => setEditing(false) : undefined}
          onEnabled={() => setEditing(false)}
        />
      ) : (
        <SyncSummary
          binding={b}
          onEdit={() => setEditing(true)}
          onReset={() => setConfirmReset(true)}
        />
      )}
      {confirmReset && (
        <ResetDialog binding={b} onDone={refresh} onClose={() => setConfirmReset(false)} />
      )}
    </Card>
  )
}

function CardTitle({ binding: b, badges }: { binding: SyncBinding; badges: ReactNode }) {
  return (
    <span className="flex items-center gap-2">
      {objectPlural(b.objectType)}
      <span className="font-normal text-muted-foreground">
        from {b.connectorLabel}
        {!b.mine && b.ownerName ? ` · ${b.ownerName}` : ""}
      </span>
      {badges}
    </span>
  )
}

/** A set-up object at a glance: on/off, how much came in, how it matches. */
function SyncSummary({
  binding: b,
  onEdit,
  onReset,
}: {
  binding: SyncBinding
  onEdit: () => void
  onReset: () => void
}) {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: ["sync"] })
  const sync = useMutation({ mutationFn: () => api.syncBindingNow(b.id), onSuccess: refresh })
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.setSyncEnabled(b.id, on),
    onSuccess: refresh,
  })
  const scope = useQuery({
    queryKey: ["sync", "scope", b.id],
    queryFn: () => api.getSyncScope(b.id),
  })
  // The imported count moves with each pull: refetch it when one finishes.
  useEffect(() => {
    if (b.lastSyncAt) qc.invalidateQueries({ queryKey: ["sync", "scope", b.id] })
  }, [b.lastSyncAt, b.id, qc])
  const view = useQuery({
    queryKey: ["sync", "mapping", b.id],
    queryFn: () => api.getSyncMapping(b.id),
  })
  const v = view.data
  const matchKey = v?.matchKey ? v.source.find((s) => s.key === v.matchKey)?.name : null
  const facts = [
    scope.data && `${scope.data.imported} imported`,
    `into ${b.conceptName ?? v?.defaultConceptName ?? "its own concept"}`,
    v?.conceptId ? (matchKey ? `matched by ${matchKey}` : "no matching") : null,
    b.mode === "two_way" ? "two-way" : "one-way",
    b.enabled ? `synced ${ago(b.lastSyncAt)}` : `last synced ${ago(b.lastSyncAt)}`,
  ].filter(Boolean)
  const error = sync.error ?? toggle.error
  return (
    <>
      <CardHeader
        title={
          <CardTitle
            binding={b}
            badges={
              <>
                {b.resetting ? (
                  <Badge tone="amber">Resetting</Badge>
                ) : b.enabled ? (
                  <Badge tone="green">Syncing</Badge>
                ) : (
                  <Badge tone="gray">Paused</Badge>
                )}
                {b.pendingRecords > 0 && <Badge tone="blue">{b.pendingRecords} pending</Badge>}
                {b.openConflicts > 0 && <Badge tone="amber">{b.openConflicts} conflicts</Badge>}
                {b.lastError && <Badge tone="red">Error</Badge>}
              </>
            }
          />
        }
        action={
          b.resetting ? null : (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={onEdit}>
                <Settings2 className="size-4" />
                Edit setup
              </Button>
              {!b.enabled && (
                <Button size="sm" onClick={() => toggle.mutate(true)} disabled={toggle.isPending}>
                  <Play className="size-4" />
                  {toggle.isPending ? "Resuming…" : "Resume"}
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" aria-label="More">
                    <MoreHorizontal className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {b.enabled && (
                    <>
                      {/* Syncing runs on its own; this only skips the wait. */}
                      <DropdownMenuItem
                        disabled={sync.isPending || sync.isSuccess}
                        onSelect={() => sync.mutate()}
                      >
                        <RefreshCw className="size-4" />
                        {sync.isSuccess ? "Sync queued" : "Sync now"}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => toggle.mutate(false)}>
                        <Pause className="size-4" />
                        Pause
                      </DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuItem variant="destructive" onSelect={onReset}>
                    <Eraser className="size-4" />
                    Reset — delete what it imported…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )
        }
      />
      <div className="space-y-1 px-6 py-3 text-sm text-muted-foreground">
        <div>
          {b.resetting
            ? "Deleting imported records. Setup is locked until it finishes."
            : facts.join(" · ")}
        </div>
        {!b.enabled && !b.resetting && (
          <div className="text-xs">Paused — records already imported stay, nothing is updated.</div>
        )}
        {b.lastError && <div className="text-xs text-destructive">{b.lastError}</div>}
        {error && <div className="text-xs text-destructive">{setupError(error)}</div>}
      </div>
    </>
  )
}

/** Confirm a reset with what it will actually delete. */
function ResetDialog({
  binding: b,
  onDone,
  onClose,
}: {
  binding: SyncBinding
  onDone: () => void
  onClose: () => void
}) {
  const preview = useQuery({
    queryKey: ["sync", "reset", b.id],
    queryFn: () => api.getSyncReset(b.id),
    staleTime: 0,
  })
  const reset = useMutation({
    mutationFn: () => api.resetSync(b.id),
    onSuccess: () => {
      onDone()
      onClose()
    },
  })
  const n = preview.data
  const plural = (count: number) => `${count} record${count === 1 ? "" : "s"}`
  return (
    <ConfirmDialog
      title={`Reset ${objectName(b.objectType)} sync?`}
      message={
        preview.isPending ? (
          <Spinner />
        ) : !n ? (
          "Sync will be switched off and everything it imported deleted."
        ) : (
          <div className="space-y-2">
            <p>
              Sync is switched off and{" "}
              <strong className="text-foreground">{plural(n.purge)}</strong> it imported{" "}
              {n.purge === 1 ? "is" : "are"} permanently deleted. Fields and Records settings stay,
              so enabling again imports afresh.
            </p>
            {n.keep > 0 && (
              <p>
                {plural(n.keep)} that existed before (or another sync still uses) stay, unlinked.
              </p>
            )}
            <p>Records that other records still reference are kept too.</p>
          </div>
        )
      }
      confirmLabel={n ? `Delete ${plural(n.purge)}` : "Reset"}
      confirmVariant="danger"
      pending={reset.isPending}
      error={setupError(reset.error ?? preview.error)}
      onConfirm={() => reset.mutate()}
      onCancel={onClose}
    />
  )
}

const NONE = "__none"
const DEFAULT = "__default"
const NEW_FIELD = "__new"
/** Field kinds a new field may take for each source kind — exactly what the
 *  mapping accepts (an enum also fits plain text). Absent = can't create one. */
const KINDS_FOR: Record<string, ReadonlyArray<FieldKind>> = {
  text: ["text"],
  enum: ["enum", "text"],
  number: ["number"],
  date: ["date"],
  user: ["user"],
}
type SourceProp = SyncMapping["source"][number]

const SETUP_ERRORS: Record<string, string> = {
  PENDING_CHANGES: "Edits are still waiting to be pushed. Try again once they are synced.",
  SYNC_RUNNING: "A sync is running right now. Try again in a moment.",
  NOT_CONNECTED: "The integration is not connected.",
  NOT_ENABLED: "Enable sync first.",
  RESETTING: "A reset is still deleting imported records. Try again once it finishes.",
  FORBIDDEN: "Only an admin can import into one of the org's concepts.",
  BROWSE_UNSUPPORTED: "This integration can't list its records.",
  BAD_LIMIT: "Pick a whole number from 1 to 1000.",
  TOO_MANY: "Too many at once. Pick fewer.",
  CONCEPT_NOT_ALLOWED: "That concept can't receive synced records.",
  INCOMPATIBLE_FIELD: "A field doesn't fit the property mapped onto it.",
  FIELD_MAPPED_TWICE: "Each field can receive only one property.",
  NOTHING_MAPPED: "Map at least one property.",
  REQUIRED_FIELD_UNMAPPED: "Every required field of the concept needs a property",
  MATCH_KEY_UNMAPPED: "The property used to match records must be mapped.",
}

const setupError = (e: unknown): string | null => {
  if (!e) return null
  // An RpcError: the code picks the sentence; `message` carries the detail
  // (the unmapped required fields, for REQUIRED_FIELD_UNMAPPED).
  const { code, message } = e as { code?: string; message?: string }
  const text = (code && SETUP_ERRORS[code]) ?? message ?? "Something went wrong"
  return code === "REQUIRED_FIELD_UNMAPPED" && message ? `${text}: ${message}.` : text
}

const STEPS = ["Destination", "Fields", "Records", "Review"] as const

/** Name equality the way the seed and CLI see it: case, spaces, _ and - ignored. */
const nameKey = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "")

type Concept = SyncMapping["concepts"][number]

/** Map every still-unmapped property onto the same-named field that takes it. */
const mapByName = (
  concept: Concept,
  source: SyncMapping["source"],
  start: Record<string, string>,
): Record<string, string> => {
  const next = { ...start }
  for (const s of source) {
    if (next[s.key]) continue
    const taken = new Set(Object.values(next))
    const hit = concept.fields.find(
      (f) => f.accepts.includes(s.key) && !taken.has(f.id) && nameKey(f.name) === nameKey(s.name),
    )
    if (hit) next[s.key] = hit.id
  }
  return next
}

/**
 * The guided setup. The step lives here; the mapping draft lives in the keyed
 * {@link SetupSteps} below, which remounts from the saved state after each save.
 */
function SetupFlow({
  binding: b,
  admin,
  onClose,
  onEnabled,
}: {
  binding: SyncBinding
  admin: boolean
  /** Set once the object has synced: leave setup without enabling. */
  onClose?: () => void
  onEnabled: () => void
}) {
  const [step, setStep] = useState(1)
  const [visited, setVisited] = useState(1)
  const view = useQuery({
    queryKey: ["sync", "mapping", b.id],
    queryFn: () => api.getSyncMapping(b.id),
  })
  const go = (n: number) => {
    setStep(n)
    setVisited((m) => Math.max(m, n))
  }
  const v = view.data
  return (
    <>
      <CardHeader
        title={
          <CardTitle
            binding={b}
            badges={
              b.enabled ? (
                <Badge tone="green">Syncing</Badge>
              ) : (
                <Badge tone="amber">
                  Setting up · {step} of {STEPS.length}
                </Badge>
              )
            }
          />
        }
        action={
          onClose && (
            <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close setup">
              <X className="size-4" />
            </Button>
          )
        }
      />
      {view.isPending ? (
        <div className="px-6 py-4">
          <Spinner />
        </div>
      ) : view.error || !v ? (
        <p className="px-6 py-4 text-sm text-destructive">{view.error?.message}</p>
      ) : (
        <SetupSteps
          key={`${v.conceptId}|${v.configured}|${v.matchKey}|${JSON.stringify(v.fieldMap)}`}
          binding={b}
          view={v}
          admin={admin}
          step={step}
          reachable={Math.max(visited, v.configured ? STEPS.length : 1)}
          go={go}
          onClose={onClose}
          onEnabled={onEnabled}
        />
      )}
    </>
  )
}

function SetupSteps({
  binding: b,
  view,
  admin,
  step,
  reachable,
  go,
  onClose,
  onEnabled,
}: {
  binding: SyncBinding
  view: SyncMapping
  admin: boolean
  step: number
  reachable: number
  go: (n: number) => void
  onClose?: () => void
  onEnabled: () => void
}) {
  const qc = useQueryClient()
  const [conceptId, setConceptId] = useState<string>(view.conceptId ?? DEFAULT)
  const [fieldMap, setFieldMap] = useState<Record<string, string>>({ ...view.fieldMap })
  const [matchKey, setMatchKey] = useState<string>(view.matchKey ?? NONE)
  const [dirty, setDirty] = useState(false)
  const concept = view.concepts.find((c) => c.id === conceptId) ?? null

  // Switching concept: pre-fill each property onto the same-named field. Keyed on
  // the concept id alone — a refetch (e.g. after creating a field) must not
  // re-run it and wipe the choices made so far.
  const prefilledFor = useRef(conceptId)
  useEffect(() => {
    if (prefilledFor.current === conceptId) return
    prefilledFor.current = conceptId
    if (!concept || conceptId === view.conceptId) return
    setFieldMap(mapByName(concept, view.source, {}))
    setMatchKey(NONE)
  }, [concept, conceptId, view.conceptId, view.source])

  const input = {
    conceptId: concept ? concept.id : null,
    fieldMap: concept ? fieldMap : {},
    matchKey: concept && matchKey !== NONE ? matchKey : null,
  }
  const save = useMutation({
    mutationFn: () => api.saveSyncMapping(view.bindingId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["sync"] }),
  })
  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v)
      setDirty(true)
      save.reset()
    }

  // Moving on saves the mapping: past Fields, or past Destination when there is
  // nothing to map. Back never saves — the draft is kept while you look around.
  const advance = (n: number) => {
    const leavesMapping = n > 2 || (n === 2 && step === 1 && !concept)
    if (n > step && leavesMapping && (dirty || !view.configured))
      save.mutate(undefined, { onSuccess: () => go(n) })
    else go(n)
  }

  const toggle = useMutation({
    mutationFn: () => api.setSyncEnabled(b.id, true),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sync"] })
      onEnabled()
    },
  })

  const mapped = view.source.filter((s) => fieldMap[s.key])
  const nextLabel =
    step < STEPS.length
      ? `Next: ${STEPS[step]}`
      : b.enabled
        ? "Done"
        : toggle.isPending
          ? "Enabling…"
          : "Enable sync"
  const onNext = () => {
    if (step < STEPS.length) advance(step + 1)
    else if (b.enabled) onClose?.()
    else toggle.mutate()
  }
  const error = save.error ?? toggle.error

  return (
    <>
      <div className="flex border-b">
        {STEPS.map((label, i) => {
          const n = i + 1
          const done = n < step
          const current = n === step
          return (
            <button
              key={label}
              type="button"
              disabled={n > reachable || save.isPending}
              onClick={() => advance(n)}
              className={cn(
                "flex flex-1 items-center gap-2 border-b-2 px-5 py-3 text-left text-sm transition-colors",
                current
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground",
                n > reachable ? "cursor-default opacity-60" : "hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "grid size-5 shrink-0 place-items-center rounded-full border text-xs",
                  current && "border-foreground",
                  done && "border-green-600 text-green-600",
                )}
              >
                {done ? <Check className="size-3" /> : n}
              </span>
              {label}
            </button>
          )
        })}
      </div>

      <div className="space-y-4 px-6 py-5">
        {step === 1 && (
          <DestinationStep
            view={view}
            admin={admin}
            conceptId={conceptId}
            onChange={edit(setConceptId)}
          />
        )}
        {step === 2 &&
          (concept ? (
            <FieldsStep
              view={view}
              concept={concept}
              admin={admin}
              twoWay={b.mode === "two_way"}
              fieldMap={fieldMap}
              setFieldMap={edit(setFieldMap)}
              matchKey={matchKey}
              setMatchKey={edit(setMatchKey)}
            />
          ) : (
            <div className="space-y-2 text-sm">
              <p className="text-muted-foreground">
                Every property comes in, into {view.defaultConceptName} — nothing to map.
              </p>
              <p>{view.source.map((s) => s.name).join(", ")}</p>
            </div>
          ))}
        {step === 3 && <RecordsSection binding={b} />}
        {step === 4 && <ReviewStep binding={b} view={view} onEdit={go} />}
        {error && <p className="text-sm text-destructive">{setupError(error)}</p>}
      </div>

      <div className="flex items-center justify-between border-t px-6 py-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => go(step - 1)}
          disabled={step === 1 || save.isPending}
        >
          <ArrowLeft className="size-4" />
          Back
        </Button>
        <div className="flex items-center gap-3">
          {step <= 2 && dirty && (
            <span className="text-xs text-muted-foreground">Saved when you continue</span>
          )}
          <Button
            size="sm"
            onClick={onNext}
            disabled={
              save.isPending || toggle.isPending || (step === 2 && !!concept && mapped.length === 0)
            }
          >
            {save.isPending ? "Saving…" : nextLabel}
            {step < STEPS.length && <ArrowRight className="size-4" />}
          </Button>
        </div>
      </div>
    </>
  )
}

/** Where the object lands: the connector's own concept, or one of the org's. */
function DestinationStep({
  view,
  admin,
  conceptId,
  onChange,
}: {
  view: SyncMapping
  admin: boolean
  conceptId: string
  onChange: (id: string) => void
}) {
  const own = conceptId !== DEFAULT
  const [lastOwn, setLastOwn] = useState(own ? conceptId : (view.concepts[0]?.id ?? null))
  const things = objectPlural(view.objectType).toLowerCase()
  // Two options side by side, one line each; the second carries its concept
  // select at its right edge.
  const dot = (on: boolean) => (
    <span
      className={cn(
        "size-4 shrink-0 rounded-full border",
        on ? "border-[5px] border-foreground" : "border-muted-foreground/50",
      )}
    />
  )
  const option = (on: boolean) =>
    cn(
      "flex min-h-14 items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors",
      on ? "border-foreground bg-muted/40" : "hover:bg-muted/30",
    )
  const text = (title: string, hint: string) => (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{title}</span>
      <span className="block truncate text-xs text-muted-foreground">{hint}</span>
    </span>
  )
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Where should {view.connectorLabel} {things} land?
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <button
          type="button"
          aria-pressed={!own}
          className={cn(option(!own), "disabled:cursor-not-allowed disabled:opacity-60")}
          disabled={!admin}
          onClick={() => onChange(DEFAULT)}
        >
          {dot(!own)}
          {text(
            "Let Kahuna manage the concept",
            `Into “${view.defaultConceptName}” — every property, kept in sync, read-only`,
          )}
        </button>
        <div className={option(own)}>
          <button
            type="button"
            aria-pressed={own}
            className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-not-allowed disabled:opacity-60"
            disabled={!admin || !lastOwn}
            onClick={() => lastOwn && onChange(lastOwn)}
          >
            {dot(own)}
            {text("Use one of your own concepts", "You pick the field for each property")}
          </button>
          <Select
            value={own ? conceptId : ""}
            onValueChange={(id) => {
              setLastOwn(id)
              onChange(id)
            }}
            disabled={!admin || view.concepts.length === 0}
          >
            <SelectTrigger aria-label="Target concept" size="sm" className="w-40 shrink-0">
              <SelectValue placeholder="Choose…" />
            </SelectTrigger>
            <SelectContent>
              {view.concepts.map((c) => (
                <SelectItem key={c.id} value={c.id}>
                  {c.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {!admin && (
        <p className="text-xs text-muted-foreground">
          Importing into one of the org's concepts is up to an admin.
        </p>
      )}
      {(view.conceptId ?? DEFAULT) !== conceptId && view.configured && (
        <p className="text-xs text-amber-600">
          Records already synced stay where they are; syncing starts over in the new place.
        </p>
      )}
    </div>
  )
}

/** Each property onto a field (or not imported), then how existing records match. */
function FieldsStep({
  view,
  concept,
  admin,
  twoWay,
  fieldMap,
  setFieldMap,
  matchKey,
  setMatchKey,
}: {
  view: SyncMapping
  concept: Concept
  admin: boolean
  /** Tag pushable properties only while the object actually syncs both ways. */
  twoWay: boolean
  fieldMap: Record<string, string>
  setFieldMap: (f: (m: Record<string, string>) => Record<string, string>) => void
  matchKey: string
  setMatchKey: (k: string) => void
}) {
  const qc = useQueryClient()
  // A property with no fitting field: "+ New field" opens the ordinary field form,
  // prefilled from the property, on the target concept. The field exists once
  // created (it is the concept's, not the mapping's) — only the mapping waits for
  // the next step.
  const [newFor, setNewFor] = useState<SourceProp | null>(null)
  const createField = useMutation({
    mutationFn: async ({ s, v }: { s: SourceProp; v: FieldFormValue }) => {
      const field = (await api.addField({ conceptId: concept.id, ...v })) as { id: string }
      await qc.invalidateQueries({ queryKey: ["sync", "mapping", view.bindingId] })
      // The form allows settings the mapping refuses (a list field, an enum missing
      // some of the property's options): created, but say why it isn't mapped.
      const fresh = qc.getQueryData<SyncMapping>(["sync", "mapping", view.bindingId])
      const fits = fresh?.concepts
        .find((c) => c.id === concept.id)
        ?.fields.find((f) => f.id === field.id)
        ?.accepts.includes(s.key)
      if (!fits)
        throw new Error(
          `Created "${v.name}", but it can't hold ${s.name} values — so it isn't mapped.`,
        )
      return { key: s.key, fieldId: field.id }
    },
    onSuccess: ({ key, fieldId }) => {
      setNewFor(null)
      setFieldMap((m) => ({ ...m, [key]: fieldId }))
    },
  })
  const defaultsFor = (s: SourceProp) => {
    const clash = concept.fields.some((f) => nameKey(f.name) === nameKey(s.name))
    return {
      name: clash ? `${s.name} (${view.connectorLabel})` : s.name,
      kind: s.kind as FieldKind,
      config: s.kind === "enum" ? { options: [...(s.options ?? [])] } : undefined,
    }
  }
  const mapped = view.source.filter((s) => fieldMap[s.key])
  const byName = mapByName(concept, view.source, fieldMap)
  const canMapMore = Object.keys(byName).length > Object.keys(fieldMap).length
  const things = objectPlural(view.objectType).toLowerCase()

  return (
    <>
      <div className="flex items-center gap-3">
        <p className="flex-1 text-sm text-muted-foreground">
          {mapped.length} of {view.source.length} properties mapped. Unmapped ones aren't imported.
        </p>
        {canMapMore && (
          <Button variant="ghost" size="sm" onClick={() => setFieldMap(() => byName)}>
            Map rest by name
          </Button>
        )}
      </div>
      <div className="space-y-2">
        {view.source.map((s) => {
          const options = concept.fields.filter((f) => f.accepts.includes(s.key))
          const taken = new Set(
            Object.entries(fieldMap)
              .filter(([k]) => k !== s.key)
              .map(([, id]) => id),
          )
          return (
            <div key={s.key} className="flex items-center gap-3 text-sm">
              <span
                className={cn(
                  "w-44 shrink-0 truncate",
                  !fieldMap[s.key] && "text-muted-foreground",
                )}
              >
                {s.name}
                {twoWay && s.writable && (
                  <span className="ml-1 text-xs text-muted-foreground">(two-way)</span>
                )}
              </span>
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
              <Select
                value={fieldMap[s.key] ?? NONE}
                onValueChange={(v: string) => {
                  if (v === NEW_FIELD) {
                    createField.reset()
                    setNewFor(s)
                  } else
                    setFieldMap((m) => {
                      const next = { ...m }
                      if (v === NONE) delete next[s.key]
                      else next[s.key] = v
                      return next
                    })
                }}
              >
                <SelectTrigger aria-label={`Field for ${s.name}`} className="flex-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Not imported</SelectItem>
                  {options.map((f) => (
                    <SelectItem key={f.id} value={f.id} disabled={taken.has(f.id)}>
                      {f.name}
                      {f.required ? " *" : ""}
                    </SelectItem>
                  ))}
                  {admin && KINDS_FOR[s.kind] && (
                    <SelectItem value={NEW_FIELD}>+ New field “{s.name}”</SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">
            Already have some of these {things} in {concept.name}?
          </div>
          <div className="text-xs text-muted-foreground">
            A record whose field holds the same value (case-insensitive) is linked instead of
            duplicated.
          </div>
        </div>
        <Select value={matchKey} onValueChange={setMatchKey}>
          <SelectTrigger aria-label="Match key" className="w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>Don't match — always create</SelectItem>
            {mapped.map((s) => (
              <SelectItem key={s.key} value={s.key}>
                Match by {s.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {newFor && (
        <Modal title={`New field on ${concept.name}`} onClose={() => setNewFor(null)}>
          <FieldForm
            concepts={[]}
            defaults={defaultsFor(newFor)}
            kinds={KINDS_FOR[newFor.kind] ?? []}
            onSubmit={(v) => createField.mutate({ s: newFor, v })}
            onCancel={() => setNewFor(null)}
            pending={createField.isPending}
          />
          {createField.error && (
            <p className="mt-3 text-sm text-destructive">{setupError(createField.error)}</p>
          )}
        </Modal>
      )}
    </>
  )
}

/** The saved setup as tiles (each jumps back to its step), direction, and the
 *  first few records as they'd arrive. */
function ReviewStep({
  binding: b,
  view,
  onEdit,
}: {
  binding: SyncBinding
  view: SyncMapping
  onEdit: (step: number) => void
}) {
  const qc = useQueryClient()
  const input = { conceptId: view.conceptId, fieldMap: view.fieldMap, matchKey: view.matchKey }
  const preview = useQuery({
    queryKey: ["sync", "preview", view.bindingId, input],
    queryFn: () => api.previewSyncMapping(view.bindingId, input),
    staleTime: 0,
  })
  const scope = useQuery({
    queryKey: ["sync", "scope", b.id],
    queryFn: () => api.getSyncScope(b.id),
  })
  const mode = useMutation({
    mutationFn: (m: SyncBinding["mode"]) => api.setSyncMode(b.id, m),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["sync"] }),
  })
  const concept = view.concepts.find((c) => c.id === view.conceptId)
  const matchName = view.source.find((s) => s.key === view.matchKey)?.name
  const mapped = view.source.filter((s) => view.fieldMap[s.key]).map((s) => s.name)
  const s = scope.data
  const excluded = s?.picks.filter((p) => !p.included).length ?? 0
  const tiles: ReadonlyArray<{ label: string; value: string; detail?: string; step: number }> = [
    {
      label: "Destination",
      value: concept ? concept.name : view.defaultConceptName,
      detail: concept ? "your concept" : "managed by Kahuna",
      step: 1,
    },
    {
      label: "Fields",
      value: concept ? `${mapped.length} of ${view.source.length}` : "All",
      detail: concept ? mapped.join(", ") : "every property, read-only",
      step: 2,
    },
    ...(concept
      ? [
          {
            label: "Existing records",
            value: matchName ? `Match by ${matchName}` : "Always create",
            detail: matchName ? "same value → linked" : "no matching",
            step: 2,
          },
        ]
      : []),
    {
      label: "Records",
      value: !s
        ? "…"
        : s.mode === "selected"
          ? `${s.picks.length - excluded} hand-picked`
          : s.mode === "newest"
            ? `Newest ${s.limit}`
            : "All",
      detail: [
        s?.mode === "newest" ? "rolling, by last update" : s?.mode === "all" ? "everything" : null,
        excluded > 0 && s?.mode !== "selected" ? `${excluded} excluded` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      step: 3,
    },
  ]
  const rows = preview.data ?? []
  const linking = rows.filter((r) => r.matches || r.linked).length
  return (
    <div className="space-y-5">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map((t) => (
          <button
            key={t.label}
            type="button"
            onClick={() => onEdit(t.step)}
            className="group rounded-lg border px-3 py-2.5 text-left transition-colors hover:bg-muted/30"
          >
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              {t.label}
              <span className="opacity-0 transition-opacity group-hover:opacity-100">Edit</span>
            </div>
            <div className="truncate text-sm font-medium">{t.value}</div>
            {t.detail ? (
              <div className="truncate text-xs text-muted-foreground" title={t.detail}>
                {t.detail}
              </div>
            ) : null}
          </button>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div className="text-sm font-medium">First records to arrive</div>
          <div className="text-xs text-muted-foreground">
            {preview.data
              ? `${rows.length - linking} new · ${linking} linked to existing — nothing is imported yet`
              : "Nothing is imported yet"}
          </div>
        </div>
        {preview.isPending ? (
          <Spinner />
        ) : preview.error ? (
          <p className="text-sm text-destructive">{setupError(preview.error)}</p>
        ) : (
          <PreviewTable rows={rows} />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">Direction</div>
          <div className="text-xs text-muted-foreground">
            {!b.canTwoWay
              ? `${view.connectorLabel} is the source; synced fields are read-only here.`
              : b.mode === "two_way"
                ? `Edits to synced fields here are pushed back to ${view.connectorLabel}.`
                : `${view.connectorLabel} is the source; synced fields are read-only here.`}
          </div>
        </div>
        {b.canTwoWay ? (
          <Tabs
            value={b.mode}
            onValueChange={(m) => mode.mutate(m as SyncBinding["mode"])}
            className="gap-0"
          >
            <TabsList>
              <TabsTrigger value="one_way" disabled={mode.isPending}>
                {view.connectorLabel} → Kahuna
              </TabsTrigger>
              <TabsTrigger value="two_way" disabled={mode.isPending}>
                Both ways
              </TabsTrigger>
            </TabsList>
          </Tabs>
        ) : (
          <Badge tone="gray">{view.connectorLabel} → Kahuna</Badge>
        )}
      </div>
      {mode.error && <p className="text-sm text-destructive">{setupError(mode.error)}</p>}
    </div>
  )
}

/** A few remote records as the mapping would bring them in: one column per
 *  target field, then what happens to each. Nothing is written. */
function PreviewTable({ rows }: { rows: ReadonlyArray<SyncPreviewRow> }) {
  if (rows.length === 0)
    return <p className="text-sm text-muted-foreground">No records found to preview.</p>
  const columns = [...new Set(rows.flatMap((r) => r.values.map((v) => v.field)))]
  return (
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map((c) => (
              <TableHead key={c} className="text-xs">
                {c}
              </TableHead>
            ))}
            <TableHead className="text-right text-xs">Arrives as</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const byField = new Map(r.values.map((v) => [v.field, v.value]))
            return (
              <TableRow key={r.externalId}>
                {columns.map((c) => {
                  const text = show(byField.get(c))
                  return (
                    <TableCell key={c} className="max-w-56 truncate" title={text}>
                      {text === "—" ? <span className="text-muted-foreground">—</span> : text}
                    </TableCell>
                  )
                })}
                <TableCell className="text-right">
                  {r.linked ? (
                    <Badge tone="green">Already here</Badge>
                  ) : r.matches ? (
                    <Badge tone="blue">Links to {r.matches}</Badge>
                  ) : (
                    <Badge tone="gray">New</Badge>
                  )}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

const NEXT_SIZES = ["10", "25", "100"] as const
const DEFAULT_NEWEST = 25
/** Mirrors the server's cap (server/integrations/sync.ts MAX_NEWEST). */
const MAX_NEWEST = 1000

/**
 * Which remote records come in: all of them except exclusions, the newest N
 * (rolling; one that drops out stays, frozen), or only the ones picked — from a
 * newest-first list, or "the next N" at a time.
 */
function RecordsSection({ binding }: { binding: SyncBinding }) {
  const qc = useQueryClient()
  const scopeKey = ["sync", "scope", binding.id]
  const scope = useQuery({ queryKey: scopeKey, queryFn: () => api.getSyncScope(binding.id) })
  const refresh = () => {
    qc.invalidateQueries({ queryKey: scopeKey })
    qc.invalidateQueries({ queryKey: ["sync", "remote", binding.id] })
    qc.invalidateQueries({ queryKey: KEYS.bindings })
  }
  const setMode = useMutation({
    mutationFn: ({ mode, limit }: { mode: SyncScope["mode"]; limit?: number }) =>
      api.setSyncScopeMode(binding.id, mode, limit),
    onSuccess: refresh,
  })
  const [nextSize, setNextSize] = useState<string>("25")
  const next = useMutation({
    mutationFn: () => api.includeNextSync(binding.id, Number(nextSize)),
    onSuccess: refresh,
  })
  const picks = useMutation({
    mutationFn: (changes: ReadonlyArray<SyncPickChange>) => api.setSyncPicks(binding.id, changes),
    onSuccess: refresh,
  })
  const [limitText, setLimitText] = useState<string | null>(null)

  if (scope.isPending) return <Spinner />
  if (scope.error) return <p className="text-sm text-destructive">{scope.error.message}</p>
  const s = scope.data
  const excluded = s.picks.filter((p) => !p.included)
  const selected = s.picks.filter((p) => p.included)
  const error = setMode.error ?? next.error ?? picks.error
  const things = objectPlural(binding.objectType).toLowerCase()
  const limit = limitText ?? String(s.limit ?? DEFAULT_NEWEST)
  const limitN = Number(limit)
  const limitOk = Number.isInteger(limitN) && limitN >= 1 && limitN <= MAX_NEWEST
  const saveLimit = () => {
    if (limitOk && limitN !== s.limit)
      setMode.mutate({ mode: "newest", limit: limitN }, { onSuccess: () => setLimitText(null) })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs
          value={s.mode}
          onValueChange={(m) =>
            setMode.mutate({
              mode: m as SyncScope["mode"],
              limit: m === "newest" ? (s.limit ?? DEFAULT_NEWEST) : undefined,
            })
          }
          className="gap-0"
        >
          <TabsList>
            <TabsTrigger value="all" disabled={setMode.isPending}>
              All
            </TabsTrigger>
            <TabsTrigger value="newest" disabled={setMode.isPending || !s.canBrowse}>
              Newest
            </TabsTrigger>
            <TabsTrigger value="selected" disabled={setMode.isPending || !s.canBrowse}>
              Hand-picked
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <span className="text-sm text-muted-foreground">
          {s.imported} imported
          {s.mode === "selected"
            ? ` · ${selected.length} selected`
            : excluded.length > 0
              ? ` · ${excluded.length} excluded`
              : ""}
        </span>
        {s.mode === "selected" && s.canBrowse && (
          <div className="ml-auto flex items-center gap-2">
            <Select value={nextSize} onValueChange={setNextSize}>
              <SelectTrigger className="w-20" aria-label="How many">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {NEXT_SIZES.map((n) => (
                  <SelectItem key={n} value={n}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="sm"
              onClick={() => next.mutate()}
              disabled={next.isPending}
            >
              <Plus className="size-4" />
              {next.isPending ? "Adding…" : "Import next newest"}
            </Button>
          </div>
        )}
      </div>

      {s.mode === "newest" ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            Keep the
            <Input
              type="number"
              min={1}
              max={MAX_NEWEST}
              value={limit}
              onChange={(e) => setLimitText(e.target.value)}
              onBlur={saveLimit}
              onKeyDown={(e) => e.key === "Enter" && saveLimit()}
              aria-label="How many"
              className="h-8 w-24"
            />
            most recently updated {things} in sync.
          </div>
          <p className="text-xs text-muted-foreground">
            {limitOk
              ? `It rolls forward as ${binding.connectorLabel} changes. One that drops out stays here as it is and stops updating.`
              : `A whole number from 1 to ${MAX_NEWEST}.`}
          </p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {s.mode === "all"
            ? `Everything in ${binding.connectorLabel} is imported, except records you untick or stop syncing from the record page.`
            : `Only ticked records are imported. Unticking one archives it here (or unlinks it, in your own concept).`}
        </p>
      )}
      {next.data && (
        <p className="text-sm text-muted-foreground">
          {next.data.added === 0 ? "Nothing new to add." : `Added ${next.data.added}.`}
        </p>
      )}
      {error && <p className="text-sm text-destructive">{setupError(error)}</p>}

      {s.mode === "selected" && selected.length > 0 && (
        // The remote list is newest first, so a pick made a while ago is pages
        // down — list the picks themselves, or "N selected" points at nothing.
        <details className="rounded-md border px-3 py-2 text-sm" open>
          <summary className="cursor-pointer font-medium">Selected ({selected.length})</summary>
          <div className="mt-2 max-h-64 divide-y overflow-y-auto">
            {selected.map((p) => (
              <Label
                key={p.externalId}
                className="flex cursor-pointer items-center gap-3 py-1.5 font-normal"
              >
                <Checkbox
                  checked
                  disabled={picks.isPending}
                  onCheckedChange={() =>
                    picks.mutate([{ externalId: p.externalId, state: "clear" }])
                  }
                />
                <span className="min-w-0 flex-1 truncate text-foreground">{p.label}</span>
                {p.linked ? (
                  <Badge tone="green">Imported</Badge>
                ) : (
                  <Badge tone="blue">Queued</Badge>
                )}
              </Label>
            ))}
          </div>
        </details>
      )}

      {s.mode !== "newest" &&
        (s.canBrowse ? (
          <RemoteList
            binding={binding}
            mode={s.mode}
            busy={picks.isPending}
            onPick={(c) => picks.mutate([c])}
          />
        ) : (
          s.mode === "all" &&
          excluded.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Nothing excluded. Use “Stop syncing” on a record to leave it out.
            </p>
          )
        ))}

      {s.mode !== "selected" && excluded.length > 0 && (
        <details className="rounded-md border px-3 py-2 text-sm" open={!s.canBrowse}>
          <summary className="cursor-pointer font-medium">Excluded ({excluded.length})</summary>
          <div className="mt-2 divide-y">
            {excluded.map((p) => (
              <div key={p.externalId} className="flex items-center gap-3 py-1.5">
                <span className="min-w-0 flex-1 truncate">{p.label}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={picks.isPending}
                  onClick={() => picks.mutate([{ externalId: p.externalId, state: "clear" }])}
                >
                  Import again
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

/** The remote records, newest first, each with a tick that is its pick. */
function RemoteList({
  binding,
  mode,
  busy,
  onPick,
}: {
  binding: SyncBinding
  mode: SyncScope["mode"]
  busy: boolean
  onPick: (change: SyncPickChange) => void
}) {
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  useEffect(() => {
    const t = setTimeout(() => setQuery(search), 300)
    return () => clearTimeout(t)
  }, [search])
  const remote = useInfiniteQuery({
    queryKey: ["sync", "remote", binding.id, query],
    queryFn: ({ pageParam }) =>
      api.browseSyncRemote(binding.id, { search: query, page: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextPage,
  })
  const items = remote.data?.pages.flatMap((p) => p.items) ?? []
  const ticked = (i: SyncRemoteItem) => (mode === "all" ? i.pick !== false : i.pick === true)

  return (
    <div className="space-y-2">
      <FilterInput
        value={search}
        onChange={setSearch}
        placeholder={`Search ${binding.connectorLabel}…`}
        className="w-72"
      />
      <div className="max-h-96 divide-y overflow-y-auto rounded-md border">
        {remote.isPending ? (
          <div className="p-3">
            <Spinner />
          </div>
        ) : remote.error ? (
          <p className="p-3 text-sm text-destructive">{setupError(remote.error)}</p>
        ) : items.length === 0 ? (
          <p className="p-3 text-sm text-muted-foreground">No records found.</p>
        ) : (
          items.map((i) => (
            <Label
              key={i.externalId}
              className="flex cursor-pointer items-center gap-3 px-3 py-2 font-normal"
            >
              <Checkbox
                checked={ticked(i)}
                disabled={busy}
                onCheckedChange={(c) =>
                  onPick({
                    externalId: i.externalId,
                    label: i.label,
                    state:
                      mode === "all"
                        ? c === true
                          ? "clear"
                          : "exclude"
                        : c === true
                          ? "include"
                          : "clear",
                  })
                }
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-foreground">{i.label}</span>
                {i.detail && (
                  <span className="block truncate text-xs text-muted-foreground">{i.detail}</span>
                )}
              </span>
              {i.linked ? (
                <Badge tone="green">Imported</Badge>
              ) : i.pick === false ? (
                <Badge tone="gray">Excluded</Badge>
              ) : ticked(i) ? (
                <Badge tone="blue">Queued</Badge>
              ) : null}
            </Label>
          ))
        )}
      </div>
      {remote.hasNextPage && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => remote.fetchNextPage()}
          disabled={remote.isFetchingNextPage}
        >
          {remote.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  )
}

function ConflictsCard({ connector }: { connector: (id: string) => boolean }) {
  const conflicts = useQuery({ queryKey: KEYS.conflicts, queryFn: api.listSyncConflicts })
  const mine = (conflicts.data ?? []).filter((c) => connector(c.connector))
  if (mine.length === 0) return null
  return (
    <Card>
      <CardHeader title={`Sync conflicts (${mine.length})`} />
      <div className="divide-y">
        {mine.map((c) => (
          <ConflictRow key={c.id} conflict={c} />
        ))}
      </div>
    </Card>
  )
}

function ConflictRow({ conflict: c }: { conflict: SyncConflict }) {
  const qc = useQueryClient()
  const resolve = useMutation({
    mutationFn: (keep: "local" | "remote") => api.resolveSyncConflict(c.id, keep),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEYS.conflicts })
      qc.invalidateQueries({ queryKey: KEYS.bindings })
    },
  })
  const record = c.recordTitle ?? "Untitled record"
  return (
    <div className="flex flex-wrap items-center gap-3 px-6 py-3 text-sm">
      <div className="min-w-0 flex-1">
        <div className="font-medium">
          {c.conceptName ?? "Record"} · {record}
          {c.kind === "field" ? ` · ${c.fieldName ?? "field"}` : ""}
        </div>
        {c.kind === "field" ? (
          <div className="text-xs text-muted-foreground">
            Yours: <span className="text-foreground">{show(c.localValue)}</span> · Theirs:{" "}
            <span className="text-foreground">{show(c.remoteValue)}</span>
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">
            Deleted in {c.connector} while edited here — the record was archived.
          </div>
        )}
        <Feedback error={resolve.error} />
      </div>
      {c.kind === "field" && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => resolve.mutate("local")}
          disabled={resolve.isPending}
        >
          Keep mine
        </Button>
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={() => resolve.mutate("remote")}
        disabled={resolve.isPending}
      >
        {c.kind === "field" ? "Keep theirs" : "Dismiss"}
      </Button>
    </div>
  )
}

const bindingOf = (payload: unknown) =>
  typeof payload === "object" && payload !== null && "bindingId" in payload
    ? String((payload as { bindingId: unknown }).bindingId)
    : null

function FailedJobsCard({ bindingIds }: { bindingIds: ReadonlySet<string> }) {
  const jobs = useQuery({ queryKey: KEYS.jobs, queryFn: api.listFailedSyncJobs })
  const mine = (jobs.data ?? []).filter((j) => {
    const b = bindingOf(j.payload)
    return b !== null && bindingIds.has(b)
  })
  if (mine.length === 0) return null
  return (
    <Card>
      <CardHeader title={`Failed sync jobs (${mine.length})`} />
      <div className="divide-y">
        {mine.map((j) => (
          <JobRow key={j.id} job={j} />
        ))}
      </div>
    </Card>
  )
}

function JobRow({ job: j }: { job: FailedSyncJob }) {
  const qc = useQueryClient()
  const retry = useMutation({
    mutationFn: () => api.retrySyncJob(j.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEYS.jobs }),
  })
  return (
    <div className="flex flex-wrap items-center gap-3 px-6 py-3 text-sm">
      <div className="min-w-0 flex-1">
        <div className="font-medium">
          {j.kind} <span className="text-muted-foreground">· {j.attempts} attempts</span>
        </div>
        <div className="truncate text-xs text-destructive">{j.lastError ?? "Unknown error"}</div>
        <Feedback error={retry.error} />
      </div>
      <Button variant="outline" size="sm" onClick={() => retry.mutate()} disabled={retry.isPending}>
        <RotateCcw className="size-4" />
        Retry
      </Button>
    </div>
  )
}
