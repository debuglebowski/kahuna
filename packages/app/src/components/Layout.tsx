import { useLiveQuery } from "@tanstack/react-db"
import {
  Check,
  ChevronLeft,
  ChevronsUpDown,
  PanelLeftClose,
  PanelLeftOpen,
  Settings2,
} from "lucide-react"
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useLocation, useNavigate } from "react-router-dom"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { APP_NAME, IS_DEV } from "../lib/appEnv"
import {
  conceptsCollection,
  KEY,
  sidebarViewsCollection,
  useRegisterCollection,
} from "../lib/collections"
import { ConceptIcon } from "../lib/icons"
import {
  DEFAULT_VIEW,
  type ResolvedSection,
  useDashboards,
  useResolvedView,
} from "../lib/sidebarViews"
import { useLiveSync } from "../lib/useLiveSync"
import { useSafetyRefetch } from "../lib/useSafetyRefetch"
import { cn } from "../lib/utils"
import { canSeeSettingsItem, SETTINGS_NAV, useIsAdmin } from "../pages/settings/SettingsLayout"
import { IdentityMenu } from "./IdentityMenu"
import { ViewNav } from "./sidebar/ViewNav"
import { UpdateNotice } from "./UpdateNotice"
import { IconButton } from "./ui"

/** Remember whether the user minimized the sidebar, its width, and which view is active. */
const COLLAPSED_KEY = "km.sidebar.collapsed"
const ACTIVE_VIEW_KEY = "km.sidebar.activeView"
const WIDTH_KEY = "km.sidebar.width"
const MIN_WIDTH = 180
const MAX_WIDTH = 480
const DEFAULT_WIDTH = 240
const read = (key: string): string => {
  try {
    return localStorage.getItem(key) ?? ""
  } catch {
    return ""
  }
}
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {}
}

/** Page chrome — what a page needs from the shell. Default is a centered,
 *  readable-width column that scrolls. */
interface PageChrome {
  /** Full viewport width (wide tables, tile layouts). */
  fullWidth?: boolean
  /** Fill the viewport height exactly — the page owns its inner scrolling. */
  fillHeight?: boolean
}

const PageChromeContext = createContext<(chrome: PageChrome) => void>(() => {})

/** Pages declare their shell needs instead of Layout sniffing routes. Applied
 *  before paint, reset on unmount. */
export function usePageChrome({ fullWidth = false, fillHeight = false }: PageChrome) {
  const set = useContext(PageChromeContext)
  useLayoutEffect(() => {
    set({ fullWidth, fillHeight })
    return () => set({})
  }, [set, fullWidth, fillHeight])
}

/** The settings nav as resolved sections, so {@link ViewNav} renders it like
 *  any other view. Gated entries are hidden for anyone `canSeeSettingsItem`
 *  refuses (the route guard in SettingsLayout backs this up), and a group left
 *  with nothing a member may see is dropped rather than rendered as a bare
 *  heading. */
function useSettingsSections(pathname: string): ResolvedSection[] {
  const { admin, canConfigureRoles } = useIsAdmin()
  return useMemo(
    () =>
      SETTINGS_NAV.map((group) => ({
        id: group.title,
        title: group.title,
        icon: null,
        collapsed: false,
        entries: group.items
          .filter((t) => canSeeSettingsItem(t, { admin, canConfigureRoles }))
          .map((t) => ({
            key: t.to,
            label: t.label,
            icon: t.icon,
            to: `/settings/${t.to}`,
            active: pathname.startsWith(`/settings/${t.to}`),
          })),
      })).filter((s) => s.entries.length > 0),
    [admin, canConfigureRoles, pathname],
  )
}

/** Drag handle on the sidebar's right edge — the ARIA "window splitter"
 *  pattern (focusable separator, arrow keys nudge). The sidebar sits at the
 *  viewport's left edge, so the pointer's clientX is the new width directly.
 *  Pointer capture keeps the drag alive when the cursor outruns the handle. */
function ResizeHandle({
  width,
  onResize,
  onCommit,
  onReset,
}: {
  width: number
  onResize: (width: number) => void
  onCommit: () => void
  onReset: () => void
}) {
  const [dragging, setDragging] = useState(false)
  const clamp = (x: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(x)))
  const end = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    setDragging(false)
    e.currentTarget.releasePointerCapture(e.pointerId)
    document.body.style.cursor = ""
    onCommit()
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: an interactive window splitter must be a focusable div, not <hr>
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        document.body.style.cursor = "col-resize"
        setDragging(true)
      }}
      onPointerMove={(e) => dragging && onResize(clamp(e.clientX))}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
        e.preventDefault()
        onResize(clamp(width + (e.key === "ArrowLeft" ? -16 : 16)))
        onCommit()
      }}
      className={cn(
        "absolute inset-y-0 -right-px z-10 w-[3px] cursor-col-resize transition-colors hover:bg-sidebar-primary/40 focus-visible:bg-sidebar-primary/60 focus-visible:outline-none",
        dragging && "bg-sidebar-primary/60",
      )}
    />
  )
}

export function Layout({ children }: { children: ReactNode }) {
  const loc = useLocation()
  const navigate = useNavigate()
  const [collapsed, setCollapsed] = useState(() => read(COLLAPSED_KEY) === "1")
  const [width, setWidth] = useState(() => {
    const n = Number(read(WIDTH_KEY))
    return Number.isFinite(n) && n >= MIN_WIDTH && n <= MAX_WIDTH ? n : DEFAULT_WIDTH
  })
  // Latest width for the drag-end commit (state in the closure would be stale).
  const widthRef = useRef(width)
  const resizeTo = (w: number) => {
    widthRef.current = w
    setWidth(w)
  }
  const commitWidth = () => write(WIDTH_KEY, String(widthRef.current))
  const [activeViewId, setActiveViewIdState] = useState(() => read(ACTIVE_VIEW_KEY))

  // Single live-sync connection + safety backstop (Layout wraps every authed page).
  useLiveSync()
  useSafetyRefetch()
  // Concepts stay registered (live-sync coverage app-wide) even though the
  // sidebar itself no longer resolves against them.
  useRegisterCollection(KEY.concepts, conceptsCollection)
  useRegisterCollection(KEY.views, sidebarViewsCollection)
  const { data: views } = useLiveQuery((q) => q.from({ v: sidebarViewsCollection }))
  // The server places a new (or newly shared) dashboard into the sidebar views in
  // the same write, but that write emits no live event — so when the dashboards
  // list gains or loses one, re-read the views too.
  const dashboardIds = useDashboards()
    .map((d) => d.id)
    .join()
  const seenDashboards = useRef<string | null>(null)
  useEffect(() => {
    if (seenDashboards.current !== null && seenDashboards.current !== dashboardIds)
      void sidebarViewsCollection.utils.refetch()
    seenDashboards.current = dashboardIds
  }, [dashboardIds])

  // Pager shows non-hidden views, ordered by `position` — the same order the
  // Settings → Sidebar list uses (and what drag-reorder there persists).
  const pagerViews = useMemo(() => {
    const visible = (views ?? []).filter((v) => !v.hidden).sort((a, b) => a.position - b.position)
    return visible.length > 0 ? visible : [DEFAULT_VIEW]
  }, [views])
  const activeView = pagerViews.find((v) => v.id === activeViewId) ?? pagerViews[0] ?? DEFAULT_VIEW

  const setActiveViewId = (id: string) => {
    setActiveViewIdState(id)
    write(ACTIVE_VIEW_KEY, id)
  }

  // The sidebar is read-only — sections render resolved; all editing lives in
  // Settings → Sidebar.
  const sections = useResolvedView(activeView, loc.pathname)

  // Settings is its own surface — under /settings the whole sidebar swaps to
  // the settings nav, with a "Back to app" button returning wherever you were.
  const inSettings = loc.pathname.startsWith("/settings")
  const settingsSections = useSettingsSections(loc.pathname)
  const backTo = useRef("/")
  useEffect(() => {
    if (!loc.pathname.startsWith("/settings")) backTo.current = loc.pathname + loc.search
  }, [loc])

  // What the current page asked of the shell via usePageChrome.
  const [chrome, setChrome] = useState<PageChrome>({})

  // ── collapsed rail ───────────────────────────────────────────────────────────
  if (collapsed) {
    return (
      <PageChromeContext.Provider value={setChrome}>
        <div className="flex h-dvh">
          <aside className="flex w-12 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
            <div className="flex flex-col items-center gap-1 py-4">
              <IconButton
                onClick={() => {
                  setCollapsed(false)
                  write(COLLAPSED_KEY, "0")
                }}
                aria-label="Expand sidebar"
              >
                <PanelLeftOpen size={18} />
              </IconButton>
              {inSettings && (
                <IconButton
                  onClick={() => navigate(backTo.current)}
                  aria-label="Back to app"
                  title="Back to app"
                >
                  <ChevronLeft size={18} />
                </IconButton>
              )}
              {/* The rail has no wordmark to qualify, so the marker stands alone —
                  collapsing the sidebar must not hide which environment this is. */}
              {IS_DEV && (
                <span className="rounded-sm bg-warning/15 px-1 py-0.5 text-[9px] font-semibold tracking-wide text-warning uppercase">
                  dev
                </span>
              )}
            </div>
            <nav
              key={inSettings ? "__settings__" : activeView.id}
              className="km-view-in flex flex-1 flex-col overflow-y-auto px-1.5 pb-4"
            >
              <ViewNav sections={inSettings ? settingsSections : sections} collapsed />
            </nav>
            {!inSettings && pagerViews.length > 1 && (
              <div className="flex flex-col items-center py-2">
                <ViewSwitcher
                  views={pagerViews}
                  active={activeView}
                  size="sm"
                  onSelect={setActiveViewId}
                  onManage={() => navigate("/settings/sidebar")}
                />
              </div>
            )}
            {/* The rail has no identity block, so this is its footer. Icon only —
                it still opens the same modal. */}
            <UpdateNotice collapsed />
          </aside>
          <main className="relative min-w-0 flex-1 overflow-y-auto">
            <div className={cn("px-6 py-6", chrome.fillHeight && "h-full")}>{children}</div>
          </main>
        </div>
      </PageChromeContext.Provider>
    )
  }

  // ── expanded sidebar ─────────────────────────────────────────────────────────
  return (
    <PageChromeContext.Provider value={setChrome}>
      <div className="flex h-dvh">
        <aside
          style={{ width }}
          className="relative flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
        >
          {inSettings ? (
            <div className="flex items-center gap-1.5 px-3 py-3.5">
              <button
                type="button"
                onClick={() => navigate(backTo.current)}
                className="flex flex-1 items-center gap-1.5 rounded-md border border-sidebar-border bg-sidebar-accent px-2.5 py-1.5 text-sm font-medium text-sidebar-accent-foreground shadow-xs hover:bg-sidebar-accent/70"
              >
                <ChevronLeft size={15} className="-ml-0.5 shrink-0" />
                <span className="truncate">Back to app</span>
              </button>
              <IconButton
                onClick={() => {
                  setCollapsed(true)
                  write(COLLAPSED_KEY, "1")
                }}
                aria-label="Collapse sidebar"
              >
                <PanelLeftClose size={18} />
              </IconButton>
            </div>
          ) : (
            <div className="flex items-center justify-between px-4 py-3.5">
              <div className="flex items-center gap-2">
                <img src="/favicon.svg" alt="" className="size-5 shrink-0 rounded-full" />
                <span className="text-base font-semibold tracking-tight text-sidebar-foreground">
                  {APP_NAME}
                </span>
                {IS_DEV && (
                  <span className="rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-warning uppercase">
                    dev
                  </span>
                )}
              </div>
              <div className="flex items-center gap-0.5">
                <IconButton
                  onClick={() => {
                    setCollapsed(true)
                    write(COLLAPSED_KEY, "1")
                  }}
                  aria-label="Collapse sidebar"
                >
                  <PanelLeftClose size={18} />
                </IconButton>
              </div>
            </div>
          )}

          <nav
            key={inSettings ? "__settings__" : activeView.id}
            className="km-view-in flex-1 overflow-y-auto px-2 pb-4"
          >
            {inSettings ? (
              <ViewNav sections={settingsSections} collapsed={false} />
            ) : (
              <>
                {sections.every((s) => s.entries.length === 0) && (
                  <p className="px-3 py-2 text-xs text-muted-foreground">
                    This view is empty — configure it in Settings → Sidebar.
                  </p>
                )}
                <ViewNav sections={sections} collapsed={false} />
              </>
            )}
          </nav>

          {/* View switcher — only when there's more than one view to switch
            between. Creating/editing views lives in Settings → Sidebar. */}
          {!inSettings && pagerViews.length > 1 && (
            <div className="p-2">
              <ViewSwitcher
                views={pagerViews}
                active={activeView}
                size="md"
                onSelect={setActiveViewId}
                onManage={() => navigate("/settings/sidebar")}
              />
            </div>
          )}

          {/* Its own section above the identity block. Renders nothing at all
              (divider included) unless a newer release exists. */}
          <UpdateNotice collapsed={false} />

          <div className="border-t border-sidebar-border p-2">
            <IdentityMenu />
          </div>

          <ResizeHandle
            width={width}
            onResize={resizeTo}
            onCommit={commitWidth}
            onReset={() => {
              resizeTo(DEFAULT_WIDTH)
              commitWidth()
            }}
          />
        </aside>

        <main className="relative min-w-0 flex-1 overflow-y-auto">
          <div
            className={cn(
              "px-6 py-6",
              !chrome.fullWidth && "mx-auto max-w-6xl",
              chrome.fillHeight && "h-full",
            )}
          >
            {children}
          </div>
        </main>
      </div>
    </PageChromeContext.Provider>
  )
}

/** The view switcher — a single dropdown trigger showing the active view (icon,
 *  plus name + chevron when the sidebar is wide enough). The menu lists all
 *  views, with a quiet footer link to Settings → Sidebar where views are
 *  created and edited. Built on the shadcn {@link DropdownMenu}, which owns
 *  open state, outside-click, Escape, and keyboard navigation. */
function ViewSwitcher({
  views,
  active,
  size,
  onSelect,
  onManage,
}: {
  views: { id: string; name: string; icon: string | null }[]
  active: { id: string; name: string; icon: string | null }
  size: "sm" | "md"
  onSelect: (id: string) => void
  onManage: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        title={active.name || "Untitled view"}
        aria-label="Switch view"
        className={cn(
          "flex items-center rounded-md border border-sidebar-border bg-sidebar text-sidebar-foreground shadow-xs hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
          size === "sm" ? "h-7 w-7 justify-center" : "h-8 w-full gap-2 px-2.5",
        )}
      >
        <ConceptIcon value={active.icon || "lucide:LayoutGrid"} size={size === "sm" ? 15 : 16} />
        {size === "md" && (
          <>
            <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
              {active.name || "Untitled view"}
            </span>
            <ChevronsUpDown size={13} className="shrink-0 text-sidebar-foreground/70" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={size === "sm" ? "right" : "top"}
        align={size === "sm" ? "end" : "start"}
        className="w-48"
      >
        {views.map((v) => (
          <DropdownMenuItem
            key={v.id}
            onSelect={() => onSelect(v.id)}
            className={cn(v.id === active.id && "font-medium")}
          >
            <ConceptIcon value={v.icon || "lucide:LayoutGrid"} size={14} />
            <span className="min-w-0 flex-1 truncate">{v.name || "Untitled view"}</span>
            {v.id === active.id && <Check size={14} className="shrink-0 text-muted-foreground" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onManage} className="text-xs text-muted-foreground">
          <Settings2 size={13} /> Settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
