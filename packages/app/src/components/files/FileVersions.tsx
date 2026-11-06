import { useMutation, useQuery } from "@tanstack/react-query"
import {
  Archive,
  ArchiveRestore,
  Download,
  Eye,
  FileUp,
  History,
  RotateCcw,
  Trash2,
  UploadCloud,
} from "lucide-react"
import { useRef, useState } from "react"
import { relativeTime } from "../../lib/activity"
import { type Attachment, type AttachmentVersion, api } from "../../lib/api"
import { formatBytes } from "../../lib/files"
import { useMembers } from "../../lib/members"
import { MemberAvatar, memberLabel } from "../record/AssigneePicker"
import { Badge, Button, ConfirmDialog, IconButton, Input, Modal } from "../ui"
import { FilePreview } from "./FileList"

/**
 * File versions (record files only). A file keeps its identity — name, links,
 * place on the record — while its bytes gain versions. Each version can be
 * previewed or downloaded; an older one can be restored as the latest (a NEW
 * version, history kept), or archived → restored / deleted, the same two steps
 * as a file. The latest version is only previewed or downloaded.
 */

/** Engine refusals arrive as lower-case clauses ("restore the file first"). */
const sentence = (e: unknown): string => {
  const m = (e as Error)?.message ?? "Something went wrong"
  return m.charAt(0).toUpperCase() + m.slice(1)
}

/** Pick one file (click or drop) + an optional note, then upload it as the next
 *  version. */
export function UploadVersionModal({
  file,
  onClose,
  onUploaded,
}: {
  file: Attachment
  onClose: () => void
  onUploaded: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [picked, setPicked] = useState<File | null>(null)
  const [note, setNote] = useState("")
  const [dragging, setDragging] = useState(false)
  const upload = useMutation({
    mutationFn: () => api.uploadFileVersion(file.id, picked!, note),
    onSuccess: onUploaded,
  })
  const take = (list: FileList | null) => {
    const f = list?.[0]
    if (f) setPicked(f)
  }
  return (
    <Modal title={`Upload new version · ${file.filename}`} onClose={onClose}>
      <div className="flex flex-col gap-4">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            take(e.dataTransfer.files)
          }}
          className={`flex min-h-20 w-full items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-4 text-sm transition ${
            dragging
              ? "border-primary bg-primary/5 text-foreground"
              : "border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground"
          }`}
        >
          {picked ? (
            <span className="flex min-w-0 items-center gap-2 text-foreground">
              <FileUp size={16} />
              <span className="truncate">{picked.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatBytes(picked.size)}
              </span>
            </span>
          ) : (
            <>
              <UploadCloud size={16} /> Drop a file or click to choose
            </>
          )}
        </button>
        <input
          ref={inputRef}
          type="file"
          className="hidden"
          onChange={(e) => {
            take(e.target.files)
            e.target.value = ""
          }}
        />
        <div className="flex flex-col gap-1.5 text-sm">
          <label htmlFor="version-note" className="text-muted-foreground">
            Note (optional)
          </label>
          <Input
            id="version-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What changed?"
            maxLength={500}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Becomes <b className="text-foreground">v{file.version + 1}</b>. v{file.version} stays in
          the history. The file keeps its name and its place on the record.
        </p>
        {upload.error && <p className="text-sm text-destructive">{sentence(upload.error)}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose} disabled={upload.isPending}>
            Cancel
          </Button>
          <Button onClick={() => upload.mutate()} disabled={!picked || upload.isPending}>
            {upload.isPending ? "Uploading…" : `Upload as v${file.version + 1}`}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

type Change = "latest" | "archive" | "restore" | "delete"

/**
 * Every version of one file, newest first. Readers see the list and can preview
 * or download; writers also restore as latest, archive, restore and delete.
 */
export function FileVersionsModal({
  file,
  canMutate,
  onClose,
  onChanged,
}: {
  file: Attachment
  canMutate: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const [showArchived, setShowArchived] = useState(false)
  const [previewing, setPreviewing] = useState<AttachmentVersion | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null)
  const { members } = useMembers()
  const byUser = new Map(members.map((m) => [m.userId, m]))

  const q = useQuery({
    queryKey: ["fileVersions", file.id],
    queryFn: () => api.listFileVersions(file.id),
  })
  const change = useMutation({
    mutationFn: ({ kind, n }: { kind: Change; n: number }) =>
      kind === "latest"
        ? api.restoreFileVersionAsLatest(file.id, n)
        : kind === "archive"
          ? api.archiveFileVersion(file.id, n)
          : kind === "restore"
            ? api.restoreFileVersion(file.id, n)
            : api.deleteFileVersion(file.id, n),
    onSuccess: () => {
      setConfirmDelete(null)
      setPreviewing(null)
      void q.refetch()
      onChanged()
    },
  })

  const all = q.data ?? []
  const latestN = all[0]?.n
  const archivedCount = all.filter((v) => v.archivedAt && !v.purgedAt).length
  const shown = all.filter((v) => showArchived || !v.archivedAt || v.purgedAt)
  const live = all.filter((v) => !v.archivedAt && !v.purgedAt).length
  const act = (kind: Change, n: number) => change.mutate({ kind, n })

  return (
    <Modal
      title={
        <span className="flex items-center gap-2">
          <History size={16} /> {file.filename} — versions
        </span>
      }
      onClose={onClose}
    >
      <div className="flex flex-col gap-2">
        <p className="text-xs text-muted-foreground">
          {live} live{archivedCount > 0 ? ` · ${archivedCount} archived` : ""}
        </p>
        {q.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {q.error && <p className="text-sm text-destructive">{sentence(q.error)}</p>}
        {shown.map((v) => {
          const latest = v.n === latestN
          const by = v.createdBy ? byUser.get(v.createdBy) : undefined
          const tombstone = !!v.purgedAt
          const deletedBy = v.purgedBy ? byUser.get(v.purgedBy) : undefined
          return (
            <div
              key={v.n}
              className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 ${
                tombstone
                  ? "border-dashed border-border opacity-60"
                  : v.archivedAt
                    ? "border-dashed border-amber-500/40 opacity-80"
                    : latest
                      ? "border-primary/40 bg-primary/5"
                      : "border-border"
              }`}
            >
              <span
                className={`mt-0.5 min-w-8 rounded px-1.5 text-center text-xs font-semibold ${
                  tombstone ? "line-through" : ""
                } ${latest ? "bg-primary/15 text-primary" : "bg-muted"}`}
              >
                v{v.n}
              </span>
              <div className="min-w-0 flex-1">
                {tombstone ? (
                  <p className="flex items-center gap-1.5 text-sm">
                    <Badge tone="red">deleted</Badge>
                    <span className="text-xs text-muted-foreground">
                      by {memberLabel(deletedBy)} · {relativeTime(new Date(v.purgedAt!))}
                    </span>
                  </p>
                ) : (
                  <>
                    <p className="flex flex-wrap items-center gap-1.5 text-sm">
                      <MemberAvatar member={by} size={16} />
                      <span className="font-medium">{memberLabel(by)}</span>
                      <span
                        className="text-xs text-muted-foreground"
                        title={new Date(v.createdAt).toLocaleString()}
                      >
                        · {relativeTime(new Date(v.createdAt))} · {formatBytes(v.sizeBytes)}
                      </span>
                      {latest && <Badge tone="green">Latest</Badge>}
                      {v.restoredFrom != null && <Badge tone="amber">from v{v.restoredFrom}</Badge>}
                      {v.archivedAt && <Badge tone="amber">archived</Badge>}
                    </p>
                    <p className="truncate text-xs text-muted-foreground" title={v.filename}>
                      {v.filename}
                    </p>
                    {v.note && <p className="text-xs italic text-muted-foreground">“{v.note}”</p>}
                  </>
                )}
              </div>
              {!tombstone && (
                <span className="flex shrink-0 items-center gap-0.5">
                  {v.archivedAt ? (
                    canMutate && (
                      <>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => act("restore", v.n)}
                          disabled={change.isPending}
                        >
                          <ArchiveRestore /> Restore
                        </Button>
                        <IconButton
                          aria-label={`Delete v${v.n}`}
                          variant="danger"
                          onClick={() => setConfirmDelete(v.n)}
                        >
                          <Trash2 size={13} />
                        </IconButton>
                      </>
                    )
                  ) : (
                    <>
                      <IconButton aria-label={`Preview v${v.n}`} onClick={() => setPreviewing(v)}>
                        <Eye size={13} />
                      </IconButton>
                      <a
                        href={api.fileVersionUrl(file.id, v.n)}
                        download={v.filename}
                        aria-label={`Download v${v.n}`}
                        className="rounded p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                      >
                        <Download size={13} />
                      </a>
                      {canMutate && !latest && (
                        <>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => act("latest", v.n)}
                            disabled={change.isPending || !!file.archivedAt}
                          >
                            <RotateCcw /> Restore as latest
                          </Button>
                          <IconButton
                            aria-label={`Archive v${v.n}`}
                            onClick={() => act("archive", v.n)}
                            disabled={change.isPending || !!file.archivedAt}
                          >
                            <Archive size={13} />
                          </IconButton>
                        </>
                      )}
                    </>
                  )}
                </span>
              )}
            </div>
          )
        })}
        {(archivedCount > 0 || showArchived) && (
          <button
            type="button"
            onClick={() => setShowArchived((s) => !s)}
            className="self-start text-xs text-muted-foreground hover:text-foreground"
          >
            {showArchived ? "Hide" : "Show"} archived ({archivedCount})
          </button>
        )}
        {change.error && !confirmDelete && (
          <p className="text-sm text-destructive">{sentence(change.error)}</p>
        )}
      </div>
      {previewing && (
        <FilePreview
          file={file}
          version={previewing}
          onClose={() => setPreviewing(null)}
          extraActions={
            canMutate && previewing.n !== latestN && !file.archivedAt ? (
              <Button
                size="sm"
                onClick={() => act("latest", previewing.n)}
                disabled={change.isPending}
              >
                <RotateCcw /> Restore as latest (v{(latestN ?? 0) + 1})
              </Button>
            ) : null
          }
        />
      )}
      {confirmDelete != null && (
        <ConfirmDialog
          title={`Delete version ${confirmDelete}?`}
          message={`The bytes of v${confirmDelete} are deleted permanently. The entry stays in the history as "deleted", and the deletion is logged.`}
          confirmLabel={`Delete v${confirmDelete}`}
          confirmVariant="danger"
          pending={change.isPending}
          error={change.error ? sentence(change.error) : undefined}
          onConfirm={() => act("delete", confirmDelete)}
          onCancel={() => {
            change.reset()
            setConfirmDelete(null)
          }}
        />
      )}
    </Modal>
  )
}
