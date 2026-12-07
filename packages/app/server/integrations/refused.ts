/**
 * A refusal the caller can act on: a stable `code`, its HTTP-ish status and an
 * optional human detail. `MappingInvalid` is the same thing from setup code.
 */
export class IntegrationRefused extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number, detail?: string) {
    super(detail ?? code)
    this.code = code
    this.status = status
  }
}
