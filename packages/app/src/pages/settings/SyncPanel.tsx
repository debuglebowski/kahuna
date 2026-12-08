import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  Eraser,
  Eye,
  Link2,
  ListChecks,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  Field,
  FilterInput,
  Modal,
  Spinner,
  TabBar,
  TabBarItem,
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

/**
 * One synced object: where it lands and how its properties map (Fields), and
 * which remote records come in (Records). Nothing syncs before Fields is saved
 * once, for connectors that ask for it.
 */
function ObjectCard({ binding: b, admin }: { binding: SyncBinding; admin: boolean }) {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: ["sync"] })
  const mode = useMutation({
    mutationFn: (m: SyncBinding["mode"]) => api.setSyncMode(b.id, m),
    onSuccess: refresh,
  })
  const sync = useMutation({ mutationFn: () => api.syncBindingNow(b.id), onSuccess: refresh })
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.setSyncEnabled(b.id, on),
    onSuccess: refresh,
  })
  const [confirmReset, setConfirmReset] = useState(false)
  const [tab, setTab] = useState("fields")
  // Enabling with unsaved Fields would import into the last SAVED target.
  const [fieldsDirty, setFieldsDirty] = useState(false)
  const error = mode.error ?? sync.error ?? toggle.error
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            {objectName(b.objectType)}
            {!b.mine && b.ownerName && (
              <span className="font-normal text-muted-foreground">· {b.ownerName}</span>
            )}
            {b.conceptName && (
              <span className="font-normal text-muted-foreground">→ {b.conceptName}</span>
            )}
            {b.resetting ? (
              <Badge tone="amber">Resetting</Badge>
            ) : b.enabled ? (
              <Badge tone="green">On</Badge>
            ) : (
              <Badge tone="gray">Off</Badge>
            )}
            {b.pendingRecords > 0 && <Badge tone="blue">{b.pendingRecords} pending</Badge>}
            {b.openConflicts > 0 && <Badge tone="amber">{b.openConflicts} conflicts</Badge>}
            {b.lastError && <Badge tone="red">Error</Badge>}
          </span>
        }
        action={
          <div className="flex items-center gap-2">
            {b.canTwoWay ? (
              <Select
                value={b.mode}
                onValueChange={(m) => mode.mutate(m as SyncBinding["mode"])}
                disabled={mode.isPending}
              >
                <SelectTrigger className="w-32" aria-label="Sync direction">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="one_way">One-way</SelectItem>
                  <SelectItem value="two_way">Two-way</SelectItem>
                </SelectContent>
              </Select>
            ) : (
              <Badge tone="gray">One-way</Badge>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmReset(true)}
              disabled={b.resetting}
              title="Switch off and delete everything this imported"
            >
              <Eraser className="size-4" />
              Reset
            </Button>
            {b.resetting ? null : b.enabled ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => sync.mutate()}
                  disabled={sync.isPending || sync.isSuccess}
                >
                  <RefreshCw className="size-4" />
                  {sync.isSuccess ? "Queued" : "Sync now"}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => toggle.mutate(false)}
                  disabled={toggle.isPending}
                >
                  <Pause className="size-4" />
                  Pause
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                onClick={() => toggle.mutate(true)}
                disabled={toggle.isPending || fieldsDirty}
                title={fieldsDirty ? "Save Fields first" : undefined}
              >
                <Play className="size-4" />
                {toggle.isPending ? "Enabling…" : "Enable sync"}
              </Button>
            )}
          </div>
        }
      />
      <div className="space-y-4 px-6 py-4">
        <div className="text-xs text-muted-foreground">
          {b.resetting
            ? "Resetting — deleting imported records. Setup is locked until it finishes."
            : b.enabled
              ? `Synced ${ago(b.lastSyncAt)} · full ${ago(b.lastFullSyncAt)}`
              : b.lastSyncAt
                ? `Paused — records already imported stay, nothing is updated. Last synced ${ago(b.lastSyncAt)}.`
                : "Off — nothing is imported yet. Choose Fields and Records, preview, then enable sync."}
        </div>
        {b.lastError && <div className="text-xs text-destructive">{b.lastError}</div>}
        {error && <p className="text-sm text-destructive">{setupError(error)}</p>}
        <Tabs value={tab} onValueChange={setTab} className="gap-4">
          <TabBar>
            <TabBarItem value="fields" icon={<Link2 size={16} />}>
              Fields
            </TabBarItem>
            <TabBarItem value="records" icon={<ListChecks size={16} />}>
              Records
            </TabBarItem>
          </TabBar>
          <TabsContent value="fields">
            <MappingSection binding={b} admin={admin} onDirty={setFieldsDirty} />
          </TabsContent>
          <TabsContent value="records">
            <RecordsSection binding={b} />
          </TabsContent>
        </Tabs>
      </div>
      {confirmReset && (
        <ResetDialog binding={b} onDone={refresh} onClose={() => setConfirmReset(false)} />
      )}
    </Card>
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

function MappingSection({
  binding,
  admin,
  onDirty,
}: {
  binding: SyncBinding
  admin: boolean
  onDirty: (dirty: boolean) => void
}) {
  const view = useQuery({
    queryKey: ["sync", "mapping", binding.id],
    queryFn: () => api.getSyncMapping(binding.id),
  })
  if (view.isPending) return <Spinner />
  if (view.error) return <p className="text-sm text-destructive">{view.error.message}</p>
  const v = view.data
  // Saved → fresh form from the saved state.
  return (
    <MappingForm
      key={`${v.conceptId}|${v.configured}|${v.matchKey}|${JSON.stringify(v.fieldMap)}`}
      view={v}
      admin={admin}
      twoWay={binding.mode === "two_way"}
      onDirty={onDirty}
    />
  )
}

/**
 * Where a synced object lands: the connector's own concept, or one of the org's
 * concepts with each property mapped onto a field (or skipped), plus the
 * property that links existing records instead of duplicating them. Preview
 * shows a few remote records as this (unsaved) mapping would bring them in.
 */
function MappingForm({
  view,
  admin,
  twoWay,
  onDirty,
}: {
  view: SyncMapping
  admin: boolean
  /** Tag pushable properties only while the object actually syncs both ways. */
  twoWay: boolean
  onDirty: (dirty: boolean) => void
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
    const next: Record<string, string> = {}
    for (const s of view.source) {
      const hit = concept.fields.find(
        (f) => f.accepts.includes(s.key) && f.name.trim().toLowerCase() === s.name.toLowerCase(),
      )
      if (hit && !Object.values(next).includes(hit.id)) next[s.key] = hit.id
    }
    setFieldMap(next)
    setMatchKey(NONE)
  }, [concept, conceptId, view.conceptId, view.source])

  const input = {
    conceptId: concept ? concept.id : null,
    fieldMap: concept ? fieldMap : {},
    matchKey: concept && matchKey !== NONE ? matchKey : null,
  }
  const save = useMutation({
    mutationFn: () => api.saveSyncMapping(view.bindingId, input),
    onSuccess: () => {
      setDirty(false)
      qc.invalidateQueries({ queryKey: ["sync"] })
    },
  })
  const preview = useMutation({
    mutationFn: () => api.previewSyncMapping(view.bindingId, input),
  })
  // A property with no fitting field: "+ New field" opens the ordinary field form,
  // prefilled from the property, on the target concept. The field exists once
  // created (it is the concept's, not the mapping's) — only the mapping waits for Save.
  const [newFor, setNewFor] = useState<SourceProp | null>(null)
  const createField = useMutation({
    mutationFn: async ({ s, v }: { s: SourceProp; v: FieldFormValue }) => {
      if (!concept) throw new Error("Choose a concept first")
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
      setDirty(true)
      preview.reset()
    },
  })
  const defaultsFor = (s: SourceProp) => {
    const clash = concept?.fields.some(
      (f) => f.name.trim().toLowerCase() === s.name.trim().toLowerCase(),
    )
    return {
      name: clash ? `${s.name} (${view.connectorLabel})` : s.name,
      kind: s.kind as FieldKind,
      config: s.kind === "enum" ? { options: [...(s.options ?? [])] } : undefined,
    }
  }
  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v)
      setDirty(true)
      preview.reset()
    }

  const mappedKeys = view.source.filter((s) => fieldMap[s.key])
  const changingConcept = (view.conceptId ?? DEFAULT) !== conceptId
  const canSave = dirty
  useEffect(() => {
    onDirty(dirty)
    return () => onDirty(false)
  }, [dirty, onDirty])

  return (
    <>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate()
        }}
      >
        <Field
          label="Import into"
          hint={admin ? undefined : "Importing into one of the org's concepts is up to an admin."}
        >
          <Select value={conceptId} onValueChange={edit(setConceptId)} disabled={!admin}>
            <SelectTrigger aria-label="Target concept">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {/* The connector's own concept vs. the org's — the two behave differently
                (managed + every property, vs. yours + only what you map). */}
              <SelectGroup>
                <SelectLabel>Managed by {view.connectorLabel}</SelectLabel>
                <SelectItem value={DEFAULT}>{view.defaultConceptName}</SelectItem>
              </SelectGroup>
              {view.concepts.length > 0 && (
                <SelectGroup className="mt-2">
                  <SelectLabel>Your concepts</SelectLabel>
                  {view.concepts.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        </Field>

        {concept ? (
          <>
            <div className="space-y-2">
              <div className="text-sm font-medium">Properties</div>
              {view.source.map((s) => {
                const options = concept.fields.filter((f) => f.accepts.includes(s.key))
                const taken = new Set(
                  Object.entries(fieldMap)
                    .filter(([k]) => k !== s.key)
                    .map(([, id]) => id),
                )
                return (
                  <div key={s.key} className="flex items-center gap-3 text-sm">
                    <span className="w-40 shrink-0 truncate">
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
                          edit(setFieldMap)((m: Record<string, string>) => {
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
                        <SelectItem value={NONE}>Don't import</SelectItem>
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
            <Field
              label="Match existing records by"
              hint="A record whose field already holds the same value (case-insensitive) is linked instead of duplicated."
            >
              <Select value={matchKey} onValueChange={edit(setMatchKey)}>
                <SelectTrigger aria-label="Match key">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Don't match — always create</SelectItem>
                  {mappedKeys.map((s) => (
                    <SelectItem key={s.key} value={s.key}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <p className="text-xs text-muted-foreground">
              Mapped fields are kept in sync on linked records (read-only unless two-way). Other
              fields and records stay yours. A record deleted in {view.connectorLabel} is unlinked,
              not archived.
            </p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            Every property, in a concept {view.connectorLabel} manages (read-only unless two-way).
          </p>
        )}
        {changingConcept && view.conceptId !== null && (
          <p className="text-xs text-amber-600">
            Records already synced stay where they are; syncing starts over in the new place.
          </p>
        )}

        {preview.data && <PreviewTable rows={preview.data} />}

        <div className="flex items-center gap-3">
          {(save.error || preview.error) && (
            <p className="text-sm text-destructive">{setupError(save.error ?? preview.error)}</p>
          )}
          {save.isSuccess && !dirty && <p className="text-sm text-muted-foreground">Saved.</p>}
          <div className="ml-auto flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => preview.mutate()}
              disabled={preview.isPending || (!!concept && mappedKeys.length === 0)}
            >
              <Eye className="size-4" />
              {preview.isPending ? "Loading…" : "Preview"}
            </Button>
            <Button
              type="submit"
              disabled={save.isPending || !canSave || (!!concept && mappedKeys.length === 0)}
            >
              {save.isPending ? "Saving..." : "Save"}
            </Button>
          </div>
        </div>
      </form>
      {newFor && concept && (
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

/** A few remote records as the mapping would bring them in. Nothing is written. */
function PreviewTable({ rows }: { rows: ReadonlyArray<SyncPreviewRow> }) {
  if (rows.length === 0)
    return <p className="text-sm text-muted-foreground">Nothing to preview — no records found.</p>
  return (
    <div className="rounded-md border">
      <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
        Preview — the newest {rows.length}, nothing is imported
      </div>
      <div className="divide-y">
        {rows.map((r) => (
          <div key={r.externalId} className="space-y-1 px-3 py-2 text-sm">
            <div className="flex items-center gap-2 font-medium">
              <span className="truncate">{r.label}</span>
              {r.linked ? (
                <Badge tone="green">Already imported</Badge>
              ) : r.matches ? (
                <Badge tone="blue">Links to {r.matches}</Badge>
              ) : (
                <Badge tone="gray">New record</Badge>
              )}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              {r.values.map((v) => (
                <span key={v.field}>
                  {v.field}: <span className="text-foreground">{show(v.value)}</span>
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

const NEXT_SIZES = ["10", "25", "100"] as const

/**
 * Which remote records come in: all of them except exclusions, or only the
 * ones picked — from a newest-first list, or "the next N" at a time.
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
    mutationFn: (mode: SyncScope["mode"]) => api.setSyncScopeMode(binding.id, mode),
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

  if (scope.isPending) return <Spinner />
  if (scope.error) return <p className="text-sm text-destructive">{scope.error.message}</p>
  const s = scope.data
  const excluded = s.picks.filter((p) => !p.included)
  const selected = s.picks.filter((p) => p.included)
  const error = setMode.error ?? next.error ?? picks.error

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs
          value={s.mode}
          onValueChange={(m) => setMode.mutate(m as SyncScope["mode"])}
          className="gap-0"
        >
          <TabsList>
            <TabsTrigger value="all" disabled={setMode.isPending}>
              All records
            </TabsTrigger>
            <TabsTrigger value="selected" disabled={setMode.isPending || !s.canBrowse}>
              Only selected
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <span className="text-sm text-muted-foreground">
          {s.imported} imported
          {s.mode === "all"
            ? excluded.length > 0
              ? ` · ${excluded.length} excluded`
              : ""
            : ` · ${selected.length} selected`}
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
      <p className="text-xs text-muted-foreground">
        {s.mode === "all"
          ? `Everything in ${binding.connectorLabel} is imported, except records you untick or stop syncing from the record page.`
          : `Only ticked records are imported. Unticking one archives it here (or unlinks it, in your own concept).`}
      </p>
      {next.data && (
        <p className="text-sm text-muted-foreground">
          {next.data.added === 0 ? "Nothing new to add." : `Added ${next.data.added}.`}
        </p>
      )}
      {error && <p className="text-sm text-destructive">{setupError(error)}</p>}

      {s.canBrowse ? (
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
      )}

      {s.mode === "all" && excluded.length > 0 && (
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
