import { useLiveQuery } from "@tanstack/react-db"
import { useMutation } from "@tanstack/react-query"
import { ArrowRight, ListTodo } from "lucide-react"
import { useMemo, useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import { isOverdue } from "@/components/record/DueDateControl"
import { Dot } from "@/components/record/StatusSelect"
import { Spinner } from "@/components/ui"
import { Checkbox } from "@/components/ui/checkbox"
import type { Task, TaskRecord } from "@/lib/api"
import { api } from "@/lib/api"
import { useSession } from "@/lib/auth-client"
import {
  KEY,
  taskRecordsCollection,
  taskStatusesCollection,
  tasksGlobalCollection,
  useRegisterCollection,
} from "@/lib/collections"
import { formatDateValue } from "@/lib/dates"
import { ConceptIcon } from "@/lib/icons"
import { recordHref } from "@/lib/recordHref"
import { daysOverdue, openTasksFor } from "@/lib/taskGroups"
import { pickWelcome } from "@/lib/welcomeMessages"

/** How many tasks the overview previews; the full list lives on /tasks. */
const PREVIEW = 5

type UpNext =
  | { readonly kind: "task"; readonly task: Task }
  | { readonly kind: "record"; readonly record: TaskRecord }

const dueOf = (i: UpNext) => (i.kind === "task" ? i.task.dueAt : i.record.dueAt)

/**
 * The landing page (`/`): a one-screen snack — a random big-title greeting, a
 * row of task metrics, and the viewer's most urgent open tasks (soonest due
 * first, capped at PREVIEW) with a link through to /tasks for the rest.
 * "Mine" = open tasks from the global annotation layer (cross-record) assigned to
 * the session user — done and archived tasks drop off the list — plus the
 * user's open records of concepts that opted into the task list (e.g. Linear
 * tickets), which link to their record and can't be ticked off here.
 */
export function Overview() {
  const navigate = useNavigate()
  const { data: session } = useSession()
  const me = session?.user
  // Drawn once per visit; re-renders must not reshuffle the title.
  const [welcome] = useState(() => pickWelcome(me?.name))

  useRegisterCollection(KEY.tasksGlobal, tasksGlobalCollection)
  useRegisterCollection(KEY.taskStatuses, taskStatusesCollection)
  useRegisterCollection(KEY.taskRecords, taskRecordsCollection)
  const tasksQ = useLiveQuery((q) => q.from({ t: tasksGlobalCollection }))
  const recordsQ = useLiveQuery((q) => q.from({ r: taskRecordsCollection }))
  const statusesQ = useLiveQuery((q) => q.from({ s: taskStatusesCollection }))

  const statuses = useMemo(
    () => [...(statusesQ.data ?? [])].sort((a, b) => a.position - b.position),
    [statusesQ.data],
  )
  const statusById = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses])
  const doneStatus = statuses.find((s) => s.category === "done" && !s.archivedAt)

  const { mine, metrics } = useMemo(() => {
    const uid = me?.id
    const now = new Date()
    const tasks = uid
      ? openTasksFor(tasksQ.data ?? [], uid, (t) => statusById.get(t.statusId ?? "")?.category, now)
      : []
    // Soonest due first; undated last (stable sort keeps tasks' own order there).
    const mine: UpNext[] = [
      ...tasks.map((task) => ({ kind: "task" as const, task })),
      ...(recordsQ.data ?? []).map((record) => ({ kind: "record" as const, record })),
    ].sort((a, b) => (dueOf(a) ?? "9999").localeCompare(dueOf(b) ?? "9999"))
    // Day offsets relative to today: >0 overdue, 0 today, <0 future.
    const offsets = mine.flatMap((i) => {
      const due = dueOf(i)
      return due ? [daysOverdue(due, now)] : []
    })
    return {
      mine,
      metrics: [
        { label: "Open", value: mine.length },
        { label: "Overdue", value: offsets.filter((d) => d > 0).length, alarm: true },
        { label: "Due today", value: offsets.filter((d) => d === 0).length },
        { label: "Next 7 days", value: offsets.filter((d) => d < 0 && d >= -7).length },
      ],
    }
  }, [tasksQ.data, recordsQ.data, statusById, me?.id])

  const complete = useMutation({
    mutationFn: (t: Task) => api.setTaskStatus(t.id, t.version, doneStatus?.id ?? ""),
    onSuccess: () => tasksGlobalCollection.utils.refetch(),
  })
  // A task points at its record; the route wants a record version, so resolve
  // the head version (latest published, else the draft) on click.
  const open = useMutation({
    mutationFn: async (t: Task) => {
      if (!t.subjectId) return null
      const versions = [...(await api.listVersions(t.subjectId))].sort(
        (a, b) => b.versionSeq - a.versionSeq,
      )
      return versions.find((v) => v.versionStatus === "published") ?? versions[0] ?? null
    },
    onSuccess: (head) => head && navigate(recordHref(head.id)),
  })
  const err = complete.error ?? open.error

  const body = () => {
    if (tasksQ.isLoading || statusesQ.isLoading || recordsQ.isLoading) return <Spinner />
    if (mine.length === 0)
      return <EmptyBox>Nothing assigned to you. Savor it while it lasts.</EmptyBox>
    return (
      <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
        <div className="divide-y divide-border">
          {mine.slice(0, PREVIEW).map((item) => {
            if (item.kind === "record")
              return <RecordRow key={item.record.recordId} r={item.record} />
            const t = item.task
            const status = statusById.get(t.statusId ?? "")
            return (
              <div key={t.id} className="flex items-center gap-2.5 px-4 py-3">
                <Checkbox
                  aria-label="Mark done"
                  checked={false}
                  disabled={!doneStatus || complete.isPending}
                  onCheckedChange={(c) => c === true && complete.mutate(t)}
                />
                <button
                  type="button"
                  disabled={!t.subjectId || open.isPending}
                  onClick={() => open.mutate(t)}
                  className="min-w-0 flex-1 truncate text-left text-sm text-foreground enabled:cursor-pointer enabled:hover:underline"
                >
                  {t.title}
                </button>
                {status && (
                  <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <Dot status={status} />
                    {status.name}
                  </span>
                )}
                {t.dueAt && <DueText due={t.dueAt} />}
              </div>
            )
          })}
        </div>
        {err && <p className="px-4 pb-3 text-sm text-destructive">{(err as Error).message}</p>}
      </div>
    )
  }

  return (
    <div className="mx-auto flex min-h-[80vh] w-full max-w-2xl flex-col justify-center gap-8">
      <h1 className="text-6xl leading-tight font-bold tracking-tight text-balance wrap-anywhere text-foreground">
        {welcome}
      </h1>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {metrics.map((m) => (
          <div key={m.label} className="rounded-xl border bg-card px-4 py-3 shadow-sm">
            <div className="text-xs text-muted-foreground">{m.label}</div>
            <div
              className={`mt-1 text-2xl font-semibold tabular-nums ${m.alarm && m.value > 0 ? "text-destructive" : "text-foreground"}`}
            >
              {m.value}
            </div>
          </div>
        ))}
      </div>
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
            <ListTodo size={15} />
            Up next
          </h2>
          {mine.length > PREVIEW && (
            <Link
              to="/tasks"
              className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
            >
              View all {mine.length}
              <ArrowRight size={14} />
            </Link>
          )}
        </div>
        {body()}
      </section>
    </div>
  )
}

function DueText({ due }: { due: string }) {
  return (
    <span
      className={`shrink-0 text-xs ${isOverdue(due) ? "font-medium text-destructive" : "text-muted-foreground"}`}
    >
      {formatDateValue(due)}
    </span>
  )
}

/** A task-list record (e.g. a Linear ticket): opens the record; no checkbox. */
function RecordRow({ r }: { r: TaskRecord }) {
  return (
    <div className="flex items-center gap-2.5 px-4 py-3">
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <ConceptIcon value={r.conceptIcon || "lucide:CircleDot"} size={14} />
      </span>
      <Link
        to={recordHref(r.recordVersionId)}
        className="min-w-0 flex-1 truncate text-sm text-foreground hover:underline"
      >
        {r.title}
      </Link>
      <span className="shrink-0 text-xs text-muted-foreground">
        {r.status ? `${r.conceptName} · ${r.status}` : r.conceptName}
      </span>
      {r.dueAt && <DueText due={r.dueAt} />}
    </div>
  )
}

function EmptyBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-[160px] items-center justify-center rounded-xl border border-dashed p-8">
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  )
}
