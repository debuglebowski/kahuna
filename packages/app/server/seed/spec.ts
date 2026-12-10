import type { FieldConfig, FieldKind, TaskPrioritySpec, TaskStatusSpec } from "#engine"

/**
 * Default task statuses seeded for every new org (the annotation layer). Editable
 * afterwards in settings. `category` carries completion/grouping semantics so
 * nothing keys off the name; exactly one is `isDefault` (applied to new tasks).
 * Colors come from the PILL_COLORS palette so the settings picker shows them.
 */
export const defaultTaskStatuses: ReadonlyArray<TaskStatusSpec> = [
  { name: "Inbox", category: "todo", color: "#6b7280", isDefault: true },
  { name: "Todo", category: "todo", color: "#64748b" },
  { name: "In progress", category: "active", color: "#3b82f6" },
  { name: "Review", category: "active", color: "#8b5cf6" },
  { name: "Done", category: "done", color: "#22c55e" },
  { name: "Cancelled", category: "cancelled", color: "#78716c" },
]

/** Default task priorities seeded for every new org (ordered most → least
 *  urgent; a new task starts with none). Editable afterwards in settings. */
export const defaultTaskPriorities: ReadonlyArray<TaskPrioritySpec> = [
  { name: "Urgent", color: "#ef4444" },
  { name: "High", color: "#f97316" },
  { name: "Medium", color: "#f59e0b" },
  { name: "Low", color: "#3b82f6" },
  { name: "Someday", color: "#6b7280" },
]

export interface FieldSpec {
  readonly name: string
  readonly kind: FieldKind
  readonly config?: FieldConfig
  /** relation fields: the target concept's name, resolved to an id by the runner. */
  readonly targetName?: string
  /** Display glyph: a literal emoji or `lucide:Name` (see engine `Field.icon`). */
  readonly icon?: string
}

export interface ConceptSpec {
  readonly name: string
  /** Names this concept was seeded under before (so a re-seed finds it, not a twin). */
  readonly formerNames?: ReadonlyArray<string>
  /** Optional plural display label; the sidebar prefers it over `name`. */
  readonly pluralName?: string
  readonly description?: string
  /** Display glyph: a literal emoji or `lucide:Name` (see engine `Concept.icon`). */
  readonly icon?: string
  /** Display color: a hex from the web app's pill palette (see `PILL_COLORS`);
   *  tints the concept's records in the relationship graph. */
  readonly color?: string
  /** The field that names a record (set as the concept's title field). */
  readonly title?: string
  readonly fields: ReadonlyArray<FieldSpec>
}

/**
 * The Kahuna application model — a documentation-centric CRM + compliance
 * setup, defined entirely as data over the general engine. The runner folds it
 * into create-concept / add-field calls (event-sourced).
 *
 * Ownership/authorship uses the built-in `user` field kind (a real bauth_user,
 * validated against bauth_member at the app boundary). Inter-concept links are
 * `relation` fields whose `targetName` is resolved to a concept id at seed time:
 *
 *   Contact   -Works at->   Company
 *   Contact   -Reports to-> Contact (self — org chart)
 *   Note      -About->      Company
 *   Agreement -Based on->   Agreement Template
 *   Agreement -For->        Company
 *   Agreement -Signed by->  Contact
 *
 * Field names are display labels (fields are keyed by id), in sentence case.
 */
export const kahunaSpec: ReadonlyArray<ConceptSpec> = [
  {
    name: "Company",
    pluralName: "Companies",
    description: "A customer or counterparty — the hub of the graph.",
    icon: "🏢",
    color: "#3b82f6",
    title: "Name",
    fields: [{ name: "Name", kind: "text" }],
  },
  {
    name: "Contact",
    formerNames: ["CompanyContact"],
    pluralName: "Contacts",
    description: "A person at a company.",
    icon: "lucide:Contact",
    color: "#10b981",
    title: "Name",
    fields: [
      { name: "Name", kind: "text" },
      { name: "Email", kind: "text", config: { format: "email" }, icon: "✉️" },
      {
        name: "Works at",
        kind: "relation",
        targetName: "Company",
        config: { cardinality: "one" },
        icon: "🏢",
      },
      {
        name: "Reports to",
        kind: "relation",
        targetName: "Contact",
        config: { cardinality: "one" },
        icon: "lucide:Network",
      },
    ],
  },
  {
    name: "Note",
    formerNames: ["CompanyNote"],
    pluralName: "Notes",
    description: "A freeform note about a company.",
    icon: "📝",
    color: "#f59e0b",
    title: "Body",
    fields: [
      { name: "Body", kind: "text" },
      { name: "Noted on", kind: "date", icon: "📅" },
      { name: "Author", kind: "user", icon: "👤" },
      {
        name: "About",
        kind: "relation",
        targetName: "Company",
        config: { cardinality: "one" },
      },
    ],
  },
  {
    name: "Agreement Template",
    formerNames: ["AgreementTemplate"],
    pluralName: "Agreement Templates",
    description: "A master template that agreements are executed from.",
    icon: "📋",
    color: "#8b5cf6",
    title: "Name",
    fields: [
      { name: "Name", kind: "text" },
      { name: "Doc type", kind: "enum", config: { options: ["msa", "dpa", "nda", "sow"] } },
      {
        name: "Status",
        kind: "enum",
        config: {
          options: ["draft", "active", "deprecated"],
          transitions: { draft: ["active"], active: ["deprecated"], deprecated: [] },
        },
      },
      { name: "Version", kind: "number" },
      { name: "Owner", kind: "user", icon: "👤" },
      { name: "Body", kind: "file", icon: "📎" },
    ],
  },
  {
    name: "Agreement",
    pluralName: "Agreements",
    description: "An executed agreement — based on a template, for a company.",
    icon: "lucide:FileText",
    color: "#6366f1",
    title: "Title",
    fields: [
      { name: "Title", kind: "text" },
      {
        name: "Status",
        kind: "enum",
        config: {
          options: ["draft", "active", "expired", "terminated"],
          transitions: {
            draft: ["active"],
            active: ["expired", "terminated"],
            expired: [],
            terminated: [],
          },
        },
      },
      { name: "Effective date", kind: "date", icon: "📅" },
      { name: "Expiry date", kind: "date", icon: "📅" },
      { name: "Version", kind: "number" },
      { name: "Owner", kind: "user", icon: "👤" },
      { name: "File", kind: "file", icon: "📎" },
      {
        name: "Based on",
        kind: "relation",
        targetName: "Agreement Template",
        config: { cardinality: "one" },
      },
      {
        name: "For",
        kind: "relation",
        targetName: "Company",
        config: { cardinality: "one" },
      },
      {
        name: "Signed by",
        kind: "relation",
        targetName: "Contact",
        config: { cardinality: "one" },
      },
    ],
  },
  {
    name: "Policy",
    pluralName: "Policies",
    description: "An internal governance policy with a review cadence.",
    icon: "🛡️",
    color: "#f43f5e",
    title: "Title",
    fields: [
      { name: "Title", kind: "text" },
      {
        name: "Category",
        kind: "enum",
        config: { options: ["security", "privacy", "hr", "finance"] },
      },
      {
        name: "Status",
        kind: "enum",
        config: {
          options: ["draft", "review", "approved", "published", "archived"],
          transitions: {
            draft: ["review"],
            review: ["approved", "draft"],
            approved: ["published"],
            published: ["archived"],
            archived: [],
          },
        },
      },
      { name: "Version", kind: "number" },
      { name: "Effective date", kind: "date" },
      { name: "Review due", kind: "date" },
      { name: "Owner", kind: "user" },
      { name: "Approved by", kind: "user" },
      { name: "File", kind: "file" },
    ],
  },
  {
    name: "Runbook",
    pluralName: "Runbooks",
    description: "An internal operational runbook with a review cadence.",
    icon: "lucide:BookOpen",
    color: "#14b8a6",
    title: "Title",
    fields: [
      { name: "Title", kind: "text" },
      {
        name: "Category",
        kind: "enum",
        config: { options: ["incident", "onboarding", "deploy", "support"] },
      },
      {
        name: "Status",
        kind: "enum",
        config: {
          options: ["draft", "review", "published", "archived"],
          transitions: {
            draft: ["review"],
            review: ["published", "draft"],
            published: ["archived"],
            archived: [],
          },
        },
      },
      { name: "Review due", kind: "date" },
      { name: "Owner", kind: "user" },
      { name: "File", kind: "file" },
    ],
  },
]
