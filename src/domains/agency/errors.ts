/**
 * An expected refusal from an agency command. `status` maps to HTTP, `code`
 * is stable for clients, and `field` names the form field to mark when the
 * problem belongs to one.
 */
export class AgencyError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field?: string;

  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.name = "AgencyError";
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export function isAgencyError(value: unknown): value is AgencyError {
  return value instanceof AgencyError || Boolean(
    value && typeof value === "object" && (value as { name?: unknown }).name === "AgencyError" &&
    typeof (value as { status?: unknown }).status === "number" && typeof (value as { code?: unknown }).code === "string"
  );
}

export const forbidden = (message = "You don't have permission to do that.") => new AgencyError(403, "forbidden", message);
export const notFound = (message: string) => new AgencyError(404, "not_found", message);
export const invalid = (field: string, message: string, code = "invalid") => new AgencyError(422, code, message, field);
export const conflict = (code: string, message: string, field?: string) => new AgencyError(409, code, message, field);
