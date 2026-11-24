import {
  closestCorners,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import { AlignLeft, CircleUserRound } from "lucide-react"
import { type ReactNode, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { MemberAvatar, memberLabel, type OrgMember } from "@/components/record/AssigneePicker"
import { isOverdue } from "@/components/record/DueDateControl"
import { Dot } from "@/components/record/StatusSelect"
import { PriorityFlag } from "@/components/tasks/PriorityControl"
import { Badge, LabelChip } from "@/components/ui"
import type { Concept, Label, Task, TaskPriority, TaskStatus, TaskSubjectRef } from "@/lib/api"
import { api } from "@/lib/api"
import { ConceptIcon } from "@/lib/icons"
import { isSnoozed, shortDate } from "@/lib/taskGroups"
import { cn } from "@/lib/utils"
import type { TaskRowMeta } from "./TaskDirectory"

/** Column droppable ids carry the status id ("" = the no-status column). */
const colUid = (statusId: string) => `col:${statusId}`
const colStatus = (uid: string) => uid.slice(4)

/**
 * Tasks as cards in one column per (live) status; dragging a card to another
 * column sets its status. The optimistic move lives in a local override until
 * the refetch confirms or reverts it (same shape as the kanban widget). Closed
 * columns (done / cancelled) show only when `showClosed`. Clicking a card opens
 * the task editor.
 */
export function TaskBoard({
  tasks,
  statuses,
  showClosed,
  priorityById,
  labelById,
  refBySubject,
  conceptById,
  memberByUserId,
  meta,
  canMutate,
  onEdit,
  onSaved,
}: {
  tasks: ReadonlyArray<Task>
  statuses: ReadonlyArray<TaskStatus>
  showClosed: boolean
  priorityById: ReadonlyMap<string, TaskPriority>
  labelById: ReadonlyMap<string, Label>
  refBySubject: ReadonlyMap<string, TaskSubjectRef>
  conceptById: ReadonlyMap<string, Concept>
  memberByUserId: ReadonlyMap<string, OrgMember>
  meta: ReadonlySet<TaskRowMeta>
  canMutate: (t: Task) => boolean
  onEdit: (t: Task) => void
  onSaved: () => Promise<unknown> | void
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }))
  const [activeId, setActiveId] = useState<string | null>(null)
  // taskId -> statusId: shown until the refetch reconciles.
  const [pending, setPending] = useState<Record<string, string>>({})
  const [moveError, setMoveError] = useState<string | null>(null)
  // A completed drag still fires a click on the source card — swallow that one.
  const suppressClick = useRef(false)

  const effective = useMemo(
    () =>
      tasks.map((t) =>
        pending[t.id] !== undefined ? { ...t, statusId: pending[t.id] || null } : t,
      ),
    [tasks, pending],
  )

  const columns = useMemo(() => {
    const known = new Set(statuses.map((s) => s.id))
    const byStatus = new Map<string, Task[]>()
    for (const t of effective) {
      const key = t.statusId && known.has(t.statusId) ? t.statusId : ""
      const bucket = byStatus.get(key)
      if (bucket) bucket.push(t)
      else byStatus.set(key, [t])
    }
    const cols: Array<{ id: string; status: TaskStatus | null; tasks: Task[] }> = []
    const none = byStatus.get("") ?? []
    if (none.length > 0) cols.push({ id: "", status: null, tasks: none })
    for (const s of statuses) {
      const cards = byStatus.get(s.id) ?? []
      const closed = s.category === "done" || s.category === "cancelled"
      // Archived statuses only earn a column while tasks still sit in them.
      if (s.archivedAt && cards.length === 0) continue
      if (closed && !showClosed && cards.length === 0) continue
      cols.push({ id: s.id, status: s, tasks: cards })
    }
    return cols
  }, [effective, statuses, showClosed])

  const activeTask = activeId ? effective.find((t) => t.id === activeId) : undefined

  const onDragStart = (e: DragStartEvent) => setActiveId(String(e.active.id))

  const onDragEnd = async (e: DragEndEvent) => {
    setActiveId(null)
    suppressClick.current = true
    setTimeout(() => {
      suppressClick.current = false
    }, 0)
    if (!e.over) return
    const taskId = String(e.active.id)
    const target = colStatus(String(e.over.id))
    // Resolve against the RAW task — its version is the concurrency token.
    const task = tasks.find((t) => t.id === taskId)
    if (!task || !target || (task.statusId ?? "") === target) return
    setPending((p) => ({ ...p, [taskId]: target }))
    setMoveError(null)
    try {
      await api.setTaskStatus(task.id, task.version, target)
    } catch (err) {
      setMoveError((err as Error).message?.slice(0, 200) || "Couldn't move the task.")
    } finally {
      await onSaved()
      setPending((p) => {
        const { [taskId]: _, ...rest } = p
        return rest
      })
    }
  }

  const open = (t: Task) => {
    if (suppressClick.current) return
    onEdit(t)
  }

  const card = (t: Task, ghost?: boolean) => (
    <TaskCard
      task={t}
      priority={priorityById.get(t.priorityId ?? "")}
      taskLabels={t.labelIds.flatMap((id) => {
        const l = labelById.get(id)
        return l ? [l] : []
      })}
      subjectRef={t.subjectId ? refBySubject.get(t.subjectId) : undefined}
      concept={
        t.subjectId ? conceptById.get(refBySubject.get(t.subjectId)?.conceptId ?? "") : undefined
      }
      assigneeMember={t.assignee ? memberByUserId.get(t.assignee) : undefined}
      closed={
        statuses.find((s) => s.id === t.statusId)?.category === "done" ||
        statuses.find((s) => s.id === t.statusId)?.category === "cancelled"
      }
      meta={meta}
      ghost={ghost}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {moveError && (
        <p className="shrink-0 truncate pb-2 text-xs text-destructive" title={moveError}>
          {moveError}
        </p>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={() => setActiveId(null)}
      >
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-1">
          {columns.map((c) => (
            <BoardColumn
              key={c.id || "__none"}
              uid={colUid(c.id)}
              title={c.status?.name ?? "No status"}
              status={c.status}
              count={c.tasks.length}
              // The synthetic no-status column isn't a valid status to set.
              droppable={c.id !== "" && !c.status?.archivedAt}
            >
              {c.tasks.map((t) => (
                <DraggableCard key={t.id} id={t.id} draggable={canMutate(t)} onOpen={() => open(t)}>
                  {card(t)}
                </DraggableCard>
              ))}
            </BoardColumn>
          ))}
        </div>
        {createPortal(
          <DragOverlay>{activeTask ? card(activeTask, true) : null}</DragOverlay>,
          document.body,
        )}
      </DndContext>
    </div>
  )
}

function BoardColumn({
  uid,
  title,
  status,
  count,
  droppable,
  children,
}: {
  uid: string
  title: string
  status: TaskStatus | null
  count: number
  droppable: boolean
  children: ReactNode
}) {
  const { setNodeRef, isOver } = useDroppable({ id: uid, disabled: !droppable })
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex w-72 shrink-0 flex-col rounded-xl border border-transparent bg-muted/40",
        isOver && "border-ring",
      )}
    >
      <div className="flex shrink-0 items-center gap-2 px-3 py-2 text-sm font-medium">
        {status ? (
          <Dot status={status} />
        ) : (
          <span className="size-2 rounded-full border border-muted-foreground/60" />
        )}
        <span className="truncate">{title}</span>
        <span className="text-muted-foreground tabular-nums">{count}</span>
      </div>
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2 pt-0">{children}</div>
    </div>
  )
}

function DraggableCard({
  id,
  draggable,
  onOpen,
  children,
}: {
  id: string
  draggable: boolean
  onOpen: () => void
  children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id,
    disabled: !draggable,
  })
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: dnd-kit's `attributes` spread supplies role="button" + tabIndex
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
      className={cn("cursor-pointer", draggable && "touch-none", isDragging && "opacity-40")}
    >
      {children}
    </div>
  )
}

/** One card's face — also the drag-overlay ghost. */
function TaskCard({
  task,
  priority,
  taskLabels,
  subjectRef,
  concept,
  assigneeMember,
  closed,
  meta,
  ghost,
}: {
  task: Task
  priority: TaskPriority | undefined
  taskLabels: ReadonlyArray<Label>
  subjectRef: TaskSubjectRef | undefined
  concept: Concept | undefined
  assigneeMember: OrgMember | undefined
  closed: boolean
  meta: ReadonlySet<TaskRowMeta>
  ghost?: boolean
}) {
  const snoozed = isSnoozed(task, new Date())
  const showLabels = meta.has("labels") && taskLabels.length > 0
  return (
    <div
      className={cn(
        "space-y-1.5 rounded-lg border border-border bg-card p-2.5 shadow-xs hover:bg-accent/40",
        ghost && "w-68 shadow-md",
      )}
    >
      <div className="flex items-start gap-1.5">
        {meta.has("priority") && priority && (
          <span className="mt-0.5 shrink-0">
            <PriorityFlag priority={priority} size={13} />
          </span>
        )}
        <span
          className={cn(
            "min-w-0 flex-1 text-sm",
            closed ? "text-muted-foreground line-through" : "text-foreground",
          )}
        >
          {task.title}
        </span>
        {task.description && (
          <AlignLeft size={13} className="mt-0.5 shrink-0 text-muted-foreground/60" />
        )}
      </div>

      {(showLabels || (task.blockedAt && !closed) || (snoozed && !closed)) && (
        <div className="flex flex-wrap items-center gap-1">
          {showLabels &&
            taskLabels.map((l) => (
              <LabelChip key={l.id} color={l.color} primary={l.primary}>
                {l.name}
              </LabelChip>
            ))}
          {task.blockedAt && !closed && <Badge tone="red">Blocked</Badge>}
          {snoozed && task.snoozedUntil && !closed && (
            <Badge tone="amber">Snoozed · {shortDate(task.snoozedUntil)}</Badge>
          )}
        </div>
      )}

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {subjectRef && (
          <span className="flex min-w-0 items-center gap-1.5">
            <ConceptIcon value={concept?.icon || "lucide:CircleDot"} size={12} />
            <span className="truncate">{subjectRef.label}</span>
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {meta.has("due") && task.dueAt && (
            <span
              className={cn(isOverdue(task.dueAt) && !closed && "font-medium text-destructive")}
            >
              {shortDate(task.dueAt)}
            </span>
          )}
          {meta.has("assignee") &&
            (assigneeMember ? (
              <span title={memberLabel(assigneeMember)}>
                <MemberAvatar member={assigneeMember} size={18} />
              </span>
            ) : (
              <CircleUserRound size={16} className="text-muted-foreground/50" />
            ))}
        </span>
      </div>
    </div>
  )
}
