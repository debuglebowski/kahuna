import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Badge, InfoHint } from "../../components/ui"
import { api, type Concept, type Field, type TaskSource } from "../../lib/api"
import { msgOf } from "./ConceptEditor"

const NONE = "__none"

/**
 * "Show in task list": lets this concept's records appear in each member's
 * task list (/tasks + Overview) — the ones whose Assignee field is them, minus
 * those whose Status is one of the "counts as done" values. Saves immediately
 * (its own RPC, like Single record). Offered on managed concepts too: that is
 * the point for e.g. synced Linear tickets.
 */
export function TaskListSection({
  concept,
  fields,
  admin,
}: {
  concept: Concept
  /** The concept's live (non-archived) fields. */
  fields: ReadonlyArray<Field>
  admin: boolean
}) {
  const qc = useQueryClient()
  const ts = concept.taskSource
  const userFields = fields.filter((f) => f.kind === "user" && !f.config?.multiple)
  const enumFields = fields.filter((f) => f.kind === "enum" && !f.config?.multiple)
  const dateFields = fields.filter((f) => f.kind === "date")

  const save = useMutation({
    mutationFn: (next: TaskSource | null) => api.setConceptTaskSource(concept.id, next),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["concepts"] })
      qc.invalidateQueries({ queryKey: ["live", "concepts"] })
      qc.invalidateQueries({ queryKey: ["live", "taskRecords"] })
    },
  })
  const disabled = !admin || save.isPending
  const update = (patch: Partial<TaskSource>) => ts && save.mutate({ ...ts, ...patch })

  const turnOn = () => {
    if (ts) return save.mutate({ ...ts, enabled: true })
    const assignee = userFields[0]
    if (!assignee) return
    save.mutate({
      enabled: true,
      assigneeFieldId: assignee.id,
      statusFieldId: enumFields[0]?.id ?? null,
      closedValues: [],
      dueFieldId: dateFields[0]?.id ?? null,
    })
  }

  const status = enumFields.find((f) => f.id === ts?.statusFieldId)
  const options = status?.config?.options ?? []

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="flex items-center gap-3">
        <Checkbox
          id="task-list-toggle"
          checked={!!ts?.enabled}
          disabled={disabled || (!ts && userFields.length === 0)}
          onCheckedChange={(v) => (v === true ? turnOn() : update({ enabled: false }))}
        />
        <label htmlFor="task-list-toggle" className="text-sm font-medium text-foreground">
          Show in task list
        </label>
        <InfoHint
          text="Each member sees this concept's records assigned to them in their task list and on the Overview, next to their tasks. Records whose status counts as done are left out."
          label="Show in task list — more info"
        />
        {ts?.enabled && <Badge tone="blue">On</Badge>}
      </div>
      {!ts && userFields.length === 0 && (
        <p className="pl-7 text-xs text-muted-foreground">
          Needs a single-member field (kind Member) to know whose list a record belongs in.
        </p>
      )}

      {ts?.enabled && (
        <div className="grid grid-cols-2 gap-3 pl-7">
          <Pick label="Assignee">
            <Select
              value={ts.assigneeFieldId}
              disabled={disabled}
              onValueChange={(v) => update({ assigneeFieldId: v })}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {userFields.map((f) => (
                  <SelectItem key={f.id} value={f.id}>
                    {f.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Pick>

          <Pick label="Due date">
            <Select
              value={ts.dueFieldId ?? NONE}
              disabled={disabled}
              onValueChange={(v) => update({ dueFieldId: v === NONE ? null : v })}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>None</SelectItem>
                {dateFields.map((f) => (
                  <SelectItem key={f.id} value={f.id}>
                    {f.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Pick>

          <Pick label="Status">
            <Select
              value={ts.statusFieldId ?? NONE}
              disabled={disabled}
              // A new status field has other options: the done set restarts.
              onValueChange={(v) =>
                update({ statusFieldId: v === NONE ? null : v, closedValues: [] })
              }
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>None</SelectItem>
                {enumFields.map((f) => (
                  <SelectItem key={f.id} value={f.id}>
                    {f.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Pick>

          {status && options.length > 0 && (
            <Pick label="Counts as done">
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 pt-1">
                {options.map((o) => (
                  <span key={o} className="flex items-center gap-1.5 text-sm text-foreground">
                    <Checkbox
                      aria-label={o}
                      checked={ts.closedValues.includes(o)}
                      disabled={disabled}
                      onCheckedChange={(v) =>
                        update({
                          closedValues:
                            v === true
                              ? [...ts.closedValues, o]
                              : ts.closedValues.filter((c) => c !== o),
                        })
                      }
                    />
                    {o}
                  </span>
                ))}
              </div>
            </Pick>
          )}
        </div>
      )}
      {save.error && <p className="pl-7 text-sm text-destructive">{msgOf(save.error)}</p>}
    </div>
  )
}

function Pick({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </div>
  )
}
