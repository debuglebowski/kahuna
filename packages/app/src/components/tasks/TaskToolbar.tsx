import { Columns3, List, ListFilter, SlidersHorizontal, X } from "lucide-react"
import type { ReactNode } from "react"
import { memberLabel, type OrgMember } from "@/components/record/AssigneePicker"
import { Button, Input } from "@/components/ui"
import { Checkbox } from "@/components/ui/checkbox"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { TaskGroupBy } from "@/lib/taskGroups"
import { cn } from "@/lib/utils"

/** List (grouped rows) or Board (one column per status). */
export type TaskView = "list" | "board"

/** Everything the Display menu controls (Linear-style "view options"). */
export interface TaskDisplay {
  readonly view: TaskView
  readonly groupBy: TaskGroupBy
  readonly showClosed: boolean
  /** Full page width, per view (the board wants the room, the list doesn't). */
  readonly wide: Readonly<Record<TaskView, boolean>>
}

export const DEFAULT_TASK_DISPLAY: TaskDisplay = {
  view: "list",
  groupBy: "schedule",
  showClosed: false,
  wide: { list: false, board: true },
}

const GROUPINGS: ReadonlyArray<{ value: TaskGroupBy; label: string }> = [
  { value: "schedule", label: "Schedule" },
  { value: "status", label: "Status" },
  { value: "priority", label: "Priority" },
  { value: "none", label: "No grouping" },
]

const assigneeName = (scope: string, members: ReadonlyArray<OrgMember>): string => {
  if (scope === "__me") return "Me"
  if (scope === "__none") return "Unassigned"
  const m = members.find((x) => x.userId === scope)
  return m ? memberLabel(m) : "Unknown"
}

/**
 * The task directory's toolbar, Linear-style: Filter (search + assignee) and
 * Display (view, grouping, closed, width), then — set apart — the caller's
 * action (`right`, e.g. Add task), all right-aligned; active filters show as
 * removable chips on the left. With a `title` the controls share the heading
 * row and the chips drop to a row below (only when any are active).
 * `pageControls` adds the page-only options (List/Board, full width).
 */
export function TaskToolbar({
  filter,
  onFilter,
  assignee,
  onAssignee,
  members,
  display,
  onDisplay,
  pageControls,
  right,
  title,
}: {
  filter: string
  onFilter: (v: string) => void
  assignee: string
  onAssignee: (v: string) => void
  members: ReadonlyArray<OrgMember>
  display: TaskDisplay
  onDisplay: (d: TaskDisplay) => void
  pageControls: boolean
  right?: ReactNode
  title?: string
}) {
  const active = (filter.trim() ? 1 : 0) + (assignee !== "__all" ? 1 : 0)
  const set = (patch: Partial<TaskDisplay>) => onDisplay({ ...display, ...patch })

  const chips = active > 0 && (
    <>
      {filter.trim() && <FilterChip label={`“${filter.trim()}”`} onClear={() => onFilter("")} />}
      {assignee !== "__all" && (
        <FilterChip
          label={`Assignee: ${assigneeName(assignee, members)}`}
          onClear={() => onAssignee("__all")}
        />
      )}
    </>
  )

  const controls = (
    <div className="ml-auto flex items-center gap-4">
      <div className="flex items-center gap-2">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm">
              <ListFilter size={14} />
              Filter
              {active > 0 && <span className="text-xs tabular-nums">{active}</span>}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 space-y-3 p-3">
            <Input
              autoFocus
              value={filter}
              onChange={(e) => onFilter(e.target.value)}
              placeholder="Search tasks or records…"
              className="h-8"
            />
            <OptionRow label="Assignee">
              <Select value={assignee} onValueChange={onAssignee}>
                <SelectTrigger size="sm" className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all">Everyone</SelectItem>
                  <SelectItem value="__me">Me</SelectItem>
                  <SelectItem value="__none">Unassigned</SelectItem>
                  {members.map((m) => (
                    <SelectItem key={m.userId} value={m.userId}>
                      {memberLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </OptionRow>
          </PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm">
              <SlidersHorizontal size={14} />
              Display
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 space-y-3 p-3">
            {pageControls && (
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { v: "list", label: "List", icon: List },
                    { v: "board", label: "Board", icon: Columns3 },
                  ] as const
                ).map(({ v, label, icon: Icon }) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={display.view === v}
                    onClick={() => set({ view: v })}
                    className={cn(
                      "flex flex-col items-center gap-1 rounded-md border py-2 text-xs",
                      display.view === v
                        ? "border-ring bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <Icon size={16} />
                    {label}
                  </button>
                ))}
              </div>
            )}
            {display.view === "list" && (
              <OptionRow label="Grouping">
                <Select
                  value={display.groupBy}
                  onValueChange={(v) => set({ groupBy: v as TaskGroupBy })}
                >
                  <SelectTrigger size="sm" className="w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {GROUPINGS.map((g) => (
                      <SelectItem key={g.value} value={g.value}>
                        {g.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </OptionRow>
            )}
            <CheckRow
              id="task-display-closed"
              label="Show closed tasks"
              checked={display.showClosed}
              onChange={(c) => set({ showClosed: c })}
            />
            {pageControls && (
              <CheckRow
                id="task-display-wide"
                label="Full width"
                checked={display.wide[display.view]}
                onChange={(c) => set({ wide: { ...display.wide, [display.view]: c } })}
              />
            )}
          </PopoverContent>
        </Popover>
      </div>
      {right}
    </div>
  )

  if (title) {
    return (
      <div className="shrink-0 space-y-3">
        <div className="flex items-center gap-3">
          <h2 className="text-2xl font-bold tracking-tight text-foreground">{title}</h2>
          {controls}
        </div>
        {chips && <div className="flex flex-wrap items-center gap-2">{chips}</div>}
      </div>
    )
  }
  return (
    <div className="flex shrink-0 items-center gap-2">
      {chips}
      {controls}
    </div>
  )
}

function OptionRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </div>
  )
}

function CheckRow({
  id,
  label,
  checked,
  onChange,
}: {
  id: string
  label: string
  checked: boolean
  onChange: (c: boolean) => void
}) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <Checkbox id={id} checked={checked} onCheckedChange={(c) => onChange(c === true)} />
    </label>
  )
}

function FilterChip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <span className="flex h-7 max-w-56 items-center gap-1 rounded-md border bg-muted/40 pr-1 pl-2 text-xs">
      <span className="truncate">{label}</span>
      <button
        type="button"
        aria-label={`Clear ${label}`}
        onClick={onClear}
        className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
      >
        <X size={12} />
      </button>
    </span>
  )
}
