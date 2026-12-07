/**
 * Every way this CLI can fail, mapped to an exit code a script can branch on.
 *
 * The codes are a contract with whoever writes `allt … || handle $?`, so they are
 * enumerated here rather than invented per command. Anything unmapped is 1 —
 * "it failed" — never 0.
 */
export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  unauthenticated: 3,
  forbidden: 4,
  notFound: 5,
  conflict: 6,
} as const

export type ExitCode = (typeof EXIT)[keyof typeof EXIT]

/** A failure with a message meant for a human and a code meant for a script. */
export class CliError extends Error {
  /** Exit status for `allt ... || handle $?`. */
  readonly exitCode: ExitCode
  /** What to try instead. Printed on its own line, so it can be skipped. */
  readonly hint: string | undefined

  // Fields are declared and assigned rather than written as TypeScript
  // parameter properties: those EMIT code, so `node --experimental-strip-types`
  // refuses the file outright. The CLI has to stay runnable by plain Node.
  constructor(message: string, exitCode: ExitCode = EXIT.failed, hint?: string) {
    super(message)
    this.name = "CliError"
    this.exitCode = exitCode
    this.hint = hint
  }
}

/** The server's `RpcError` — `code`, `message`, `status` (see the contract). */
interface ServerError {
  readonly code?: string
  readonly message?: string
  readonly status?: number
}

const isServerError = (e: unknown): e is ServerError =>
  typeof e === "object" && e !== null && ("code" in e || "status" in e)

/**
 * Server codes worth translating. Everything else falls through to the code
 * itself: an unmapped code printed verbatim is debuggable, whereas "Request
 * failed" is not — the same reasoning as `AUTH_CONFIG_ERRORS` in the SPA.
 */
const MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: "Not signed in.",
  NOT_A_MEMBER: "Your account is not a member of this organization.",
  DEACTIVATED: "Your account is deactivated in this organization.",
  NO_ACTIVE_ORG: "Your session has no active organization.",
  FORBIDDEN: "You do not have permission to do that.",
  MANAGED_READONLY: "That concept is managed by an integration and cannot be edited here.",
  VERSION_CONFLICT: "The record changed while this command was running.",
  NOT_FOUND: "No such record.",
  CONFLICT: "That name is already taken.",
  VALIDATION: "A value was rejected by the field's rules.",
  ILLEGAL_TRANSITION: "That enum field does not allow moving straight to that value.",
  RELATION_TARGET_MISMATCH: "That record belongs to a different concept than the relation targets.",
  FIELD_CONFIG_INVALID: "The field configuration is not valid for that kind.",
  // The block-not-cascade convention: deleting something still referenced is
  // refused rather than quietly taking its dependants with it. Each of these
  // needs to say WHAT is still using it, or the user just sees a wall.
  CONCEPT_IN_USE: "That concept still has records.",
  FIELD_IN_USE: "That field still holds values, or something references it.",
  RECORD_VERSION_IN_USE: "Another record still links to that version.",
  VERSIONING_IN_USE: "Versioning cannot be switched off while drafts or multiple versions exist.",
  TASK_STATUS_IN_USE: "Tasks still hold that status.",
  TASK_PRIORITY_IN_USE: "Tasks still hold that priority.",
  VERSION_FROZEN: "That version is published, so it cannot be edited.",
  DRAFT_EXISTS: "There is already an open draft for that record.",
  SINGLE_RECORD_PROTECTED: "A single-record concept always keeps its one record.",
  SINGLE_RECORD_CONFLICT:
    "That concept has more than one record, so it cannot become single-record.",
  RECORD_NOT_PUBLISHED: "That record has no published version yet.",
  ATTACHMENT_TOO_LARGE: "The file is larger than the server accepts.",
  // integrations
  API_KEY_REQUIRED: "An API key is required.",
  INVALID_API_KEY: "The provider rejected that API key",
  NO_WORKSPACE: "That key sees no workspace.",
  UNKNOWN_WORKSPACE: "That key does not see that workspace.",
  WORKSPACE_CHANGE_UNSUPPORTED:
    "Already connected to another workspace; switching would orphan every synced record.",
  NOT_ENABLED: "That object is not syncing; enable it first.",
  TWO_WAY_UNSUPPORTED: "That object can only sync one way.",
  PENDING_CHANGES: "Edits are still waiting to be pushed.",
  SYNC_RUNNING: "A sync is running right now.",
  RESETTING: "A reset is still deleting imported records.",
  NOT_CONNECTED: "The integration is not connected.",
  BROWSE_UNSUPPORTED: "That integration can't list its records.",
  TOO_MANY: "Too many at once.",
  CONCEPT_NOT_ALLOWED: "That concept can't receive synced records.",
  INCOMPATIBLE_FIELD: "A field doesn't fit the property mapped onto it",
  NOTHING_MAPPED: "Map at least one property.",
  REQUIRED_FIELD_UNMAPPED: "Required fields with no property mapped",
  MATCH_KEY_UNMAPPED: "The property records are matched on must be mapped.",
  UNKNOWN_FIELD: "The mapping names a field that is not on that concept",
  UNKNOWN_PROPERTY: "The mapping names a property the provider does not have",
  CANNOT_KEEP_LOCAL: "Only a field conflict can keep the local value.",
  NOT_CONFIGURED: "This server is not set up for that integration",
  NO_CAPABILITIES_ENABLED: "The org has no capabilities enabled for that integration.",
  NO_SLACK_CONNECTION: "Slack is not installed in the workspace yet.",
  INVALID_HOST: "That host is not an https origin.",
  NO_PROJECTS: "That key sees no PostHog project.",
  PROJECT_NOT_FOUND: "That key does not see that project.",
  TABLE_WEBHOOK_URL_REQUIRED: "The Clay table webhook URL is required.",
  INVALID_WEBHOOK_URL: "That is not an http(s) URL.",
  INVALID_FIELD: "Invalid setting",
  INVALID_VALUE: "Out-of-range value",
  MISSING_FIELDS: "Nothing to change.",
}

/** Codes whose server message names WHAT (a field, the provider's reason):
 *  printed after the sentence, or the user is left to guess which. */
const DETAILED = new Set([
  "INVALID_API_KEY",
  "INCOMPATIBLE_FIELD",
  "REQUIRED_FIELD_UNMAPPED",
  "UNKNOWN_FIELD",
  "UNKNOWN_PROPERTY",
  "NOT_CONFIGURED",
  "INVALID_FIELD",
  "INVALID_VALUE",
])

const HINTS: Record<string, string> = {
  UNAUTHENTICATED: "Run `allt auth login` first.",
  NO_ACTIVE_ORG: "Ask an administrator to add you to the organization.",
  PENDING_CHANGES: "Try again once they are synced.",
  SYNC_RUNNING: "Try again in a moment.",
  RESETTING: "Try again once it finishes.",
  NOT_ENABLED: "`kahuna integration enable <object>`.",
  NO_CAPABILITIES_ENABLED: "`kahuna integration settings set --google-capabilities <ids>` (admin).",
  NO_SLACK_CONNECTION: "An admin runs `kahuna integration slack connect` first.",
  VERSION_CONFLICT: "Re-run the command; it re-reads before writing.",
  CONCEPT_IN_USE: "Delete or archive its records first, or archive the concept instead.",
  FIELD_IN_USE: "Archive the field instead — archiving keeps the data and is reversible.",
  VERSIONING_IN_USE: "Publish or discard the open drafts first.",
  VERSION_FROZEN: "Open a new draft: `allt record version create <id>`.",
  DRAFT_EXISTS: "Publish or discard it: `allt record version publish|discard <id>`.",
  ILLEGAL_TRANSITION: "`allt concept get <concept>` shows the field's allowed values.",
}

/** HTTP status → exit code. The server speaks status; scripts want a code. */
export const exitCodeForStatus = (status: number | undefined): ExitCode => {
  switch (status) {
    case 401:
      return EXIT.unauthenticated
    case 403:
      return EXIT.forbidden
    case 404:
      return EXIT.notFound
    case 409:
      return EXIT.conflict
    default:
      return EXIT.failed
  }
}

/**
 * Normalise anything thrown — a `CliError`, the server's `RpcError`, a network
 * failure, a thrown string — into a message, a hint and an exit code.
 */
export const toFailure = (e: unknown): { message: string; hint?: string; exitCode: ExitCode } => {
  if (e instanceof CliError) return { message: e.message, hint: e.hint, exitCode: e.exitCode }

  if (isServerError(e)) {
    const code = e.code ?? ""
    const known = MESSAGES[code]
    return {
      // An unknown code is printed as-is; the server's own message follows when
      // it adds anything the code does not already say.
      message:
        known && DETAILED.has(code) && e.message && e.message !== code
          ? `${known}: ${e.message}`
          : (known ?? (code || e.message || "Request failed")),
      hint: HINTS[code],
      exitCode: exitCodeForStatus(e.status),
    }
  }

  // A fetch failure is the common non-server case, and its message ("fetch
  // failed") is useless on its own — say which host could not be reached.
  if (e instanceof Error) return { message: e.message, exitCode: EXIT.failed }
  return { message: String(e), exitCode: EXIT.failed }
}
