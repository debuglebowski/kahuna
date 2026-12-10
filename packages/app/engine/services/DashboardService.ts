import { PgClient } from "@effect/sql-pg"
import { Context, Effect, Layer } from "effect"
import { type AccessAction, decide } from "../domain/access"
import type { DashboardBody } from "../domain/types"
import {
  ConceptNotFound,
  DashboardConflict,
  DashboardNotFound,
  DashboardProtected,
} from "../errors"
import { OrgContext, type OrgScope } from "./OrgContext"
import { ResourceRulesService } from "./ResourceRulesService"
import { type DashboardRow, toDashboard } from "./rows"

/**
 * The org home's starting content: a greeting across the top, then the caller's
 * tasks beside the people in the org. Nothing in it names a concept — a new org
 * has none — so it is useful on day one and stays valid whatever gets built
 * later. Fresh widget ids on every call; edit it like any other dashboard.
 */
export const defaultHomeBody = (): DashboardBody => {
  const dim = { unit: "fr", value: 1, min: 6 } as const
  const widget = (type: string) => ({ id: crypto.randomUUID(), type, title: null, w: dim, h: dim })
  return {
    direction: "col",
    children: [
      // A fixed band (tiles), so the greeting doesn't grow with the window.
      { ...widget("welcome"), h: { unit: "tiles", value: 6 } },
      {
        id: crypto.randomUUID(),
        type: "group",
        direction: "row",
        w: dim,
        h: dim,
        children: [{ ...widget("tasks"), w: { ...dim, value: 2 } }, widget("members")],
      },
    ],
  } as unknown as DashboardBody
}

/** True when a dashboard body holds no widget at all (either body shape). */
export const isEmptyDashboardBody = (body: DashboardBody): boolean =>
  (body.widgets?.length ?? 0) === 0 && (body.children?.length ?? 0) === 0

/**
 * CRUD for Dashboards — configurable widget canvases. Mirrors SidebarViewService
 * exactly: `owner_id` null = org-shared (any member may read/edit), else personal
 * to that user. The `body` document is opaque here (never inspected); the web
 * client resolves it. No admin gate — the only scoping is that a user cannot
 * touch ANOTHER user's personal dashboard (enforced by `owner_id IS NULL OR
 * owner_id = actor` on every write).
 */
export class DashboardService extends Context.Service<DashboardService>()(
  "engine/DashboardService",
  {
    make: Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const resourceRules = yield* ResourceRulesService

      /** Guarantee the org has at least one shared dashboard by seeding the
       *  Default if none exists. Atomic (INSERT … WHERE NOT EXISTS), so
       *  concurrent reads never double-seed; a no-op once any shared one exists. */
      const ensureDefault = Effect.gen(function* () {
        const { orgId } = yield* OrgContext
        // Only PAGE dashboards count as the org home — record dashboards
        // (concept_id set) are templates and must never satisfy the seed guard.
        const rows = yield* sql<{ readonly id: string }>`
          INSERT INTO dashboards (org_id, owner_id, name, icon, position, body)
          SELECT ${orgId}, NULL, 'Home', 'lucide:LayoutDashboard', 0,
                 ${JSON.stringify(defaultHomeBody())}::jsonb
          WHERE NOT EXISTS (
            SELECT 1 FROM dashboards
            WHERE org_id = ${orgId} AND owner_id IS NULL AND concept_id IS NULL
          )
          RETURNING id`
        // A no-op once a shared dashboard exists. Nothing to stamp on it any
        // more: a role's blanket dashboard rule covers one made now for the same
        // reason it covers one made next year.
        void rows
      })

      /**
       * ── DASHBOARD ACCESS: DEFAULT + EXCEPTIONS ─────────────────────────────
       *
       * TWO INDEPENDENT THINGS, and keeping them apart is the point.
       *
       * OWNERSHIP (`owner_id`) is per-ACTOR: a personal dashboard is mine, and no role
       * grants or withholds that. It stays a column, and it stays the reason a
       * personal dashboard needs no rules at all.
       *
       * ROLE ACCESS is per-role rules on SHARED dashboards, materialized at creation.
       * There is no longer a "shared means everyone" default behind them — a shared
       * dashboard is visible because a rule says so, so the fallback is `false`.
       *
       * Folding ownership INTO roles was considered and rejected: it would mean
       * writing deny-for-every-role on each personal dashboard, and a deny beats the
       * actor grant that sharing writes — so the dashboard could never be shared again.
       */
      const isMine = (scope: OrgScope, ownerId: string | null): boolean =>
        ownerId !== null && ownerId === scope.actor

      /**
       * Does a rule NAME this dashboard? Not "does some rule cover it" — a rule with
       * `resource_id = null` covers every dashboard of its type, and that must not
       * sweep up other people's PERSONAL ones. A share names the id; a role's blanket
       * grant does not.
       */
      const namedGrant = (scope: OrgScope, id: string, action: AccessAction): boolean =>
        scope.policy?.rules.some(
          (r) =>
            r.resourceType === "dashboard" &&
            r.resourceId === id &&
            r.effect === "allow" &&
            r.condition === null &&
            r.actions.includes(action),
        ) ?? false

      /**
       * May this caller see one row?
       *
       * OWNERSHIP FIRST, and it is not overridable. A personal dashboard belongs to
       * its owner; sharing one works by NAMING it (that is what a grant writes), but
       * neither `system` nor a role's blanket allow may sweep up everyone's private
       * canvases. Getting this wrong is not a visible bug — it is a quiet privacy
       * leak that no page looks wrong on.
       *
       * A SHARED dashboard is then ordinary governed data: readable because a rule
       * says so, with `system` (migrations, seeds) exempt.
       */
      const maySee = (scope: OrgScope, r: DashboardRow, action: AccessAction = "view"): boolean =>
        isMine(scope, r.owner_id) ||
        namedGrant(scope, r.id, action) ||
        // No `role === "system"` branch: `systemScope` carries `unrestrictedPolicy`,
        // which `decide` short-circuits on. One exemption, expressed once.
        (r.owner_id === null &&
          scope.policy !== undefined &&
          decide(scope.policy, action, { type: "dashboard", id: r.id }, false, {
            unconditionalOnly: true,
          }))

      /** Apply the decision to rows fetched unfiltered. Safe in memory: these queries
       *  carry no LIMIT, so dropping rows cannot skew a count or truncate a page —
       *  unlike record lists, where the filter must be compiled into the SQL. */
      const applyRules = (scope: OrgScope, rows: ReadonlyArray<DashboardRow>) =>
        rows.filter((r) => maySee(scope, r))

      /** The switcher: PAGE dashboards the caller can see (org-shared + own personal).
       *  Record dashboards are per-concept templates — see `listRecordDashboards`. */
      const list = () =>
        Effect.gen(function* () {
          const scope = yield* OrgContext
          const { orgId } = scope
          yield* ensureDefault
          const rows = yield* sql<DashboardRow>`
            SELECT * FROM dashboards
            WHERE org_id = ${orgId} AND kind = 'page'
            ORDER BY position ASC, created_at ASC`
          return applyRules(scope, rows).map(toDashboard)
        })

      /** A concept's record dashboards the caller can see — org-shared + their own
       *  personal — in `position` order (the FIRST is what a bare reference opens). */
      const listRecordDashboards = (conceptId: string) =>
        Effect.gen(function* () {
          const scope = yield* OrgContext
          const { orgId } = scope
          const rows = yield* sql<DashboardRow>`
            SELECT * FROM dashboards
            WHERE org_id = ${orgId} AND kind = 'record' AND concept_id = ${conceptId}
            ORDER BY position ASC, created_at ASC`
          return applyRules(scope, rows).map(toDashboard)
        })

      /** EVERY dashboard the caller can see — page + record — for the settings
       *  management list (which groups across both kinds). One query, vs fetching
       *  record dashboards per concept. */
      const listAll = () =>
        Effect.gen(function* () {
          const scope = yield* OrgContext
          const { orgId } = scope
          yield* ensureDefault
          const rows = yield* sql<DashboardRow>`
            SELECT * FROM dashboards
            WHERE org_id = ${orgId}
            ORDER BY position ASC, created_at ASC`
          return applyRules(scope, rows).map(toDashboard)
        })

      /**
       * Resolve one dashboard for a WRITE, honouring both layers.
       *
       * Fetches by id, then applies the default (shared, or mine) plus any rule. The
       * default cannot be a SQL predicate here as it was: a rule may grant `edit` on
       * someone else's personal dashboard, and a WHERE clause that hid the row would
       * make that grant unreachable. Fails `DashboardNotFound` either way, so an
       * unshared dashboard is indistinguishable from a missing one.
       */
      const findForWrite = (id: string, action: "edit" | "delete") =>
        Effect.gen(function* () {
          const scope = yield* OrgContext
          const rows = yield* sql<DashboardRow>`
            SELECT * FROM dashboards WHERE org_id = ${scope.orgId} AND id = ${id} LIMIT 1`
          const row = rows[0]
          if (!row) return null
          const allowed = maySee(scope, row, action)
          return allowed ? row : null
        })

      /**
       * Put a page dashboard into the sidebar views it belongs to — the shared views
       * for an org dashboard, the owner's own views for a personal one — so it shows
       * up without anyone placing it by hand. A view that already lists it anywhere
       * is left alone (so a dashboard someone removed from a view stays removed only
       * until its scope changes again). Appended to the "Dashboards" section, else
       * the last section, else a new one. Same transaction as the write that calls it.
       */
      const placeInSidebars = (orgId: string, dashboardId: string, ownerId: string | null) =>
        Effect.gen(function* () {
          const views = yield* sql<{
            readonly id: string
            readonly body: {
              readonly sections?: ReadonlyArray<{
                readonly id: string
                readonly entryIds: ReadonlyArray<string>
              }>
            }
          }>`
            SELECT id, body FROM sidebar_views
            WHERE org_id = ${orgId}
              AND ${ownerId === null ? sql`owner_id IS NULL` : sql`owner_id = ${ownerId}`}
            FOR UPDATE`
          for (const view of views) {
            const sections = [...(view.body.sections ?? [])]
            if (sections.some((x) => x.entryIds.includes(dashboardId))) continue
            const named = sections.findIndex((x) => x.id === "dashboards")
            const at = named >= 0 ? named : sections.length - 1
            if (at < 0) {
              sections.push({
                id: "dashboards",
                title: "Dashboards",
                icon: null,
                entryIds: [dashboardId],
              } as (typeof sections)[number])
            } else {
              sections[at] = {
                ...sections[at]!,
                entryIds: [...sections[at]!.entryIds, dashboardId],
              }
            }
            yield* sql`
              UPDATE sidebar_views
              SET body = ${JSON.stringify({ ...view.body, sections })}::jsonb, updated_at = now()
              WHERE org_id = ${orgId} AND id = ${view.id}`
          }
        })

      const create = (input: {
        readonly name: string
        readonly icon?: string | null
        readonly scope: "personal" | "org"
        readonly body: DashboardBody
        /** "record" = a per-concept template (conceptId required; appended last in
         *  the concept's view order). Like page dashboards, may be org or personal. */
        readonly kind?: "page" | "record"
        readonly conceptId?: string | null
      }) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId, actor } = yield* OrgContext
            const isRecord = input.kind === "record"
            if (isRecord && !input.conceptId) {
              return yield* Effect.fail(new ConceptNotFound({ concept: input.conceptId ?? "" }))
            }
            const conceptId = isRecord ? input.conceptId! : null
            // Both kinds honour scope: personal = owned by the creator, org = shared.
            const ownerId = input.scope === "personal" ? actor : null
            // Position scope: a concept's record templates (append last), else the
            // caller's switcher. A bare reference opens the FIRST by position.
            const max = isRecord
              ? yield* sql<{ readonly max: number | string | null }>`
                  SELECT MAX(position) AS max FROM dashboards
                  WHERE org_id = ${orgId} AND kind = 'record' AND concept_id = ${conceptId}`
              : yield* sql<{ readonly max: number | string | null }>`
                  SELECT MAX(position) AS max FROM dashboards
                  WHERE org_id = ${orgId} AND kind = 'page'
                    AND (owner_id IS NULL OR owner_id = ${actor})`
            const position = Number(max[0]?.max ?? -1) + 1
            const rows = yield* sql<DashboardRow>`
              INSERT INTO dashboards
                (org_id, owner_id, name, icon, position, kind, concept_id, body)
              VALUES (${orgId}, ${ownerId}, ${input.name}, ${input.icon ?? null}, ${position},
                      ${isRecord ? "record" : "page"}, ${conceptId},
                      ${JSON.stringify(input.body)}::jsonb)
              RETURNING *`
            const dashboard = toDashboard(rows[0]!)
            if (!isRecord) yield* placeInSidebars(orgId, dashboard.id, ownerId)
            return dashboard
          }),
        )

      const update = (input: {
        readonly id: string
        readonly name?: string
        readonly icon?: string | null
        readonly hidden?: boolean
        readonly scope?: "personal" | "org"
        readonly body?: DashboardBody
        /** Repoint a RECORD dashboard at a different concept. The caller resets
         *  `body` alongside (its widgets reference the old concept's fields); the
         *  row is appended last in the new concept's view order. No-op for page
         *  dashboards and when the concept is unchanged. */
        readonly conceptId?: string | null
        /** Optimistic-concurrency etag: if set and the row's `updated_at` has since
         *  moved, the write is rejected so a concurrent editor isn't clobbered. */
        readonly expectedUpdatedAt?: Date
      }) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId, actor } = yield* OrgContext
            const cur = yield* findForWrite(input.id, "edit")
            if (!cur) return yield* Effect.fail(new DashboardNotFound({ id: input.id }))
            if (
              input.expectedUpdatedAt !== undefined &&
              new Date(cur.updated_at).getTime() !== input.expectedUpdatedAt.getTime()
            ) {
              return yield* Effect.fail(new DashboardConflict({ id: input.id }))
            }
            const name = input.name === undefined ? cur.name : input.name.trim()
            const icon = input.icon === undefined ? cur.icon : input.icon
            const hidden = input.hidden === undefined ? cur.hidden : input.hidden
            // Both kinds honour scope: personal = owner is the actor, org = shared.
            const ownerId =
              input.scope === undefined ? cur.owner_id : input.scope === "personal" ? actor : null
            const body = input.body === undefined ? cur.body : input.body
            // Repointing only applies to record templates and only when the concept
            // actually moves; positions are per-concept, so the row joins the tail
            // of its new concept's view order.
            const moving =
              cur.kind === "record" &&
              input.conceptId !== undefined &&
              input.conceptId !== null &&
              input.conceptId !== cur.concept_id
            if (moving) {
              const newConceptId = input.conceptId!
              const max = yield* sql<{ readonly max: number | string | null }>`
                SELECT MAX(position) AS max FROM dashboards
                WHERE org_id = ${orgId} AND kind = 'record' AND concept_id = ${newConceptId}`
              const position = Number(max[0]?.max ?? -1) + 1
              const rows = yield* sql<DashboardRow>`
                UPDATE dashboards
                SET name = ${name}, icon = ${icon}, hidden = ${hidden}, owner_id = ${ownerId},
                    concept_id = ${newConceptId}, position = ${position},
                    body = ${JSON.stringify(body)}::jsonb, updated_at = now()
                WHERE org_id = ${orgId} AND id = ${input.id}
                RETURNING *`
              return toDashboard(rows[0]!)
            }
            const rows = yield* sql<DashboardRow>`
              UPDATE dashboards
              SET name = ${name}, icon = ${icon}, hidden = ${hidden}, owner_id = ${ownerId},
                  body = ${JSON.stringify(body)}::jsonb, updated_at = now()
              WHERE org_id = ${orgId} AND id = ${input.id}
              RETURNING *`
            const dashboard = toDashboard(rows[0]!)
            // Shared ↔ personal moves it to a different set of views.
            if (cur.kind !== "record" && ownerId !== cur.owner_id)
              yield* placeInSidebars(orgId, dashboard.id, ownerId)
            return dashboard
          }),
        )

      const remove = (id: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId } = yield* OrgContext
            const row = yield* findForWrite(id, "delete")
            if (!row) return yield* Effect.fail(new DashboardNotFound({ id }))
            // The home must never empty — refuse to delete the last shared PAGE
            // dashboard. Record templates (concept_id set) are exempt from the guard.
            if (row.owner_id === null && row.concept_id === null) {
              const cnt = yield* sql<{ readonly count: number | string }>`
                SELECT COUNT(*)::int AS count FROM dashboards
                WHERE org_id = ${orgId} AND owner_id IS NULL AND concept_id IS NULL`
              if (Number(cnt[0]?.count ?? 0) <= 1) {
                return yield* Effect.fail(new DashboardProtected({ id }))
              }
            }
            yield* sql`DELETE FROM dashboards WHERE org_id = ${orgId} AND id = ${id}`
            // No FK on access_rules.resource_id (it points at any of five tables),
            // so nothing else clears these.
            yield* resourceRules.forget({ resourceType: "dashboard", resourceId: id })
            return toDashboard(row)
          }),
        )

      /** Batch-set positions (drag reorder); returns the caller's refreshed list. */
      const reorder = (orders: ReadonlyArray<{ readonly id: string; readonly position: number }>) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const { orgId, actor } = yield* OrgContext
            yield* Effect.forEach(
              orders,
              (o) =>
                sql`UPDATE dashboards SET position = ${o.position}, updated_at = now()
                  WHERE org_id = ${orgId} AND id = ${o.id}
                    AND (owner_id IS NULL OR owner_id = ${actor})`,
            )
            return yield* list()
          }),
        )

      return { list, listAll, listRecordDashboards, create, update, remove, reorder } as const
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([ResourceRulesService.layer]),
  )
}
