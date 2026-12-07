import { useState } from "react"
import { usePageChrome } from "@/components/Layout"
import { TaskDirectory } from "@/components/tasks/TaskDirectory"
import { DEFAULT_TASK_DISPLAY, type TaskDisplay } from "@/components/tasks/TaskToolbar"

const DISPLAY_KEY = "kahuna:tasks:display"

const loadDisplay = (): TaskDisplay => {
  try {
    const raw = localStorage.getItem(DISPLAY_KEY)
    if (!raw) return DEFAULT_TASK_DISPLAY
    const saved = JSON.parse(raw) as Partial<TaskDisplay>
    return {
      ...DEFAULT_TASK_DISPLAY,
      ...saved,
      wide: { ...DEFAULT_TASK_DISPLAY.wide, ...saved.wide },
    }
  } catch {
    return DEFAULT_TASK_DISPLAY
  }
}

/** The global Tasks page (`/tasks`): the shared task directory filling the
 *  viewport, so only the list/board scrolls. Display options (view, grouping,
 *  closed, full width) persist per browser. */
export function Tasks() {
  const [display, setDisplay] = useState<TaskDisplay>(loadDisplay)
  usePageChrome({ fillHeight: true, fullWidth: display.wide[display.view] })
  const change = (d: TaskDisplay) => {
    setDisplay(d)
    try {
      localStorage.setItem(DISPLAY_KEY, JSON.stringify(d))
    } catch {
      // storage unavailable — the choice just won't persist
    }
  }
  return (
    <TaskDirectory fill includeRecords title="Tasks" display={display} onDisplayChange={change} />
  )
}
