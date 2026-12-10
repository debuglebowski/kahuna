import type { MouseEvent } from "react"
import { Link } from "react-router-dom"
import { api } from "../../lib/api"
import { FieldValueCell } from "../../lib/fieldDisplay"
import { recordHref } from "../../lib/recordHref"
import { showValue } from "../../lib/utils"
import type { SaveCell } from "../InlineCellEditor"
import { DetailFieldEditor } from "./DetailFieldEditor"
import { FileFieldEditor } from "./FileFieldEditor"
import type { RecordVersionCtx } from "./types"

/** Clicking anywhere on a row triggers its editor: text/number/money inputs
 *  take the caret, everything else activates — dropdowns and pickers open,
 *  json/lists expand, bool toggles. Radix Selects open on pointerdown (not
 *  click) while plain buttons and Popover triggers respond to click, so both
 *  are dispatched — each control ignores the one it doesn't handle. */
const forwardRowClick = (e: MouseEvent<HTMLElement>) => {
  // Only skip clicks that land on the control itself (it handles them
  // natively) — the value cell stretches across the row, so its empty space
  // must forward too, not just the label's.
  if ((e.target as HTMLElement).closest("button, input, textarea, a, label")) return
  const dd = e.currentTarget.querySelector("dd")
  const input = dd?.querySelector<HTMLElement>("input, textarea")
  if (input) {
    input.focus()
    return
  }
  const btn = dd?.querySelector<HTMLElement>("button")
  if (!btn) return
  btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }))
  btn.click()
}

/** Field values in declared order, plus any orphaned state keys — field ids
 *  whose def was deleted (engine-internal `__` markers are skipped). When the
 *  record version is editable (non-versioned, or a draft) each value edits inline,
 *  autosaving per field via `updateRecord` — every save is an
 *  `RecordVersionUpdated` event, so it lands in the Activity feed. */
export function DetailsBody({ ctx }: { ctx: RecordVersionCtx }) {
  const { recordVersion, fields, editable, refetch } = ctx
  const declared = new Set(fields.map((f) => f.id))
  const extras = Object.keys(recordVersion.state).filter(
    (k) => !declared.has(k) && !k.startsWith("__"),
  )
  // One field per save; refetch (success or fail) reconciles value + version.
  const saveCell: SaveCell = async (inst, fieldId, value) => {
    try {
      await api.updateRecord(inst.id, inst.version, { [fieldId]: value })
    } finally {
      refetch()
    }
  }
  return (
    <dl className="divide-y divide-border text-sm">
      {fields.map((f) =>
        f.kind === "relation" ? (
          // A link isn't part of the record's state — it's an edge, so its value
          // comes from the record's connections. Edited in the Connections panel.
          <div key={f.id} className="flex items-start justify-between gap-4 px-6 py-2">
            <dt className="shrink-0 text-muted-foreground">{f.name}</dt>
            <dd className="min-w-0 text-right">
              <RelationLinks ctx={ctx} field={f} />
            </dd>
          </div>
        ) : f.kind === "file" ? (
          // A file property edits on its own terms: the files hang off the record
          // lineage (not the version), so it's live even on a published version —
          // and no row-click forwarding, which would fire the first file action.
          <div key={f.id} className="flex items-start justify-between gap-4 px-6 py-2">
            <dt className="shrink-0 pt-1.5 text-muted-foreground">{f.name}</dt>
            <dd className="min-w-0 max-w-md flex-1">
              <FileFieldEditor
                field={f}
                recordVersion={recordVersion}
                viewer={{ userId: ctx.myUserId, admin: ctx.admin }}
                onChanged={refetch}
              />
            </dd>
          </div>
        ) : (
          // biome-ignore lint/a11y/noStaticElementInteractions: pointer convenience only — the inner control is itself focusable and keyboard-operable
          // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard users Tab straight to the control; the row click just forwards the pointer
          <div
            key={f.id}
            className="flex items-center justify-between gap-4 px-6 py-2"
            onClick={editable ? forwardRowClick : undefined}
          >
            <dt className="shrink-0 text-muted-foreground">{f.name}</dt>
            <dd className={editable ? "min-w-0 flex-1 text-right" : "text-right"}>
              {editable ? (
                <DetailFieldEditor field={f} recordVersion={recordVersion} onSave={saveCell} />
              ) : (
                <FieldValueCell field={f} value={recordVersion.state[f.id]} />
              )}
            </dd>
          </div>
        ),
      )}
      {extras.map((k) => (
        <div key={k} className="flex items-center justify-between px-6 py-2">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="text-right text-foreground">{showValue(recordVersion.state[k])}</dd>
        </div>
      ))}
    </dl>
  )
}

/** The records a relation field points at, each a link to its record page. */
function RelationLinks({
  ctx,
  field,
}: {
  ctx: RecordVersionCtx
  field: RecordVersionCtx["fields"][number]
}) {
  const edges = ctx.related.filter((r) => r.direction === "out" && r.fieldId === field.id)
  if (edges.length === 0) return <span className="text-muted-foreground">—</span>
  const dashboard = field.config.recordDashboardId ?? null
  return (
    <span className="flex flex-wrap justify-end gap-x-2 gap-y-0.5">
      {edges.map((r) =>
        r.recordVersion ? (
          <Link
            key={r.relationId}
            to={recordHref(r.recordVersion.id, { dashboard })}
            className="truncate text-foreground underline-offset-4 hover:underline"
          >
            {r.label}
          </Link>
        ) : (
          <span key={r.relationId} className="truncate italic text-muted-foreground">
            {r.label}
          </span>
        ),
      )}
    </span>
  )
}
