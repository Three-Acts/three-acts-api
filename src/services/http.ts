import type { VercelRequest } from "@vercel/node";
import type { SiteFeature } from "../contracts/site-contract.js";
import { isAgencyError } from "../domains/agency/index.js";
import { isCmsError } from "../domains/cms-schema/index.js";
import { error, withMethods, type ApiHandler } from "../http/response.js";
import { withWorkspace } from "./workspaces.js";
import { requireFeature } from "./features.js";

export { error, json, ok } from "../http/response.js";
export type { ApiFailure, ApiHandler, ApiResponse, ApiSuccess } from "../http/response.js";

/**
 * Intentional, client-facing API error. Handlers and services throw
 * this for expected failure cases (validation, auth, unconfigured
 * dependencies); `withApi` surfaces its `status`/`code`/`message` as-is.
 * Anything else thrown is treated as a bug: logged server-side and reported
 * to the client as a generic message so internals never leak.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Extra machine-readable failure detail (e.g. a per-field validation error map), surfaced in the response envelope. */
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Translates a `CmsError` (thrown by `cms/service.ts` and the store layer)
 * or an `AgencyError` (thrown by agency commands) into the `ApiError`
 * `withApi` already knows how to render. Anything else is
 * returned as-is so the caller's normal unknown-error handling still applies.
 */
export const toApiError = (caughtError: unknown): unknown => {
  if (isCmsError(caughtError)) {
    return new ApiError(caughtError.status, caughtError.code, caughtError.message, caughtError.details);
  }
  if (isAgencyError(caughtError)) {
    return new ApiError(caughtError.status, caughtError.code, caughtError.message, caughtError.field ? { field: caughtError.field } : undefined);
  }
  return caughtError;
};

export const withApi = (
  methods: string[],
  handler: ApiHandler,
  workspace?: "required" | "optional" | "including-archived",
  feature?: SiteFeature
): ApiHandler => {
  return withMethods(methods, async (request, response) => {
    try {
      if (workspace || feature) {
        response.setHeader("Cache-Control", "no-store");
        // A cached directory may still list a site that was archived a moment ago.
        const includeArchived = workspace === "including-archived";
        const fresh = includeArchived || /^\/api\/site\/(?:revision|readiness|features|staging)\/?(?:\?|$)/.test(request.url ?? "");
        await withWorkspace(request, workspace !== "optional", () => {
          if (feature) requireFeature(feature);
          return handler(request, response);
        }, fresh, includeArchived);
      } else {
        await handler(request, response);
      }
    } catch (caughtError) {
      if (response.headersSent) {
        console.error(caughtError);
        return;
      }

      const normalizedError = caughtError instanceof ApiError ? caughtError : toApiError(caughtError);

      if (normalizedError instanceof ApiError) {
        error(response, normalizedError.status, normalizedError.code, normalizedError.message, normalizedError.details);
        return;
      }

      console.error(caughtError);
      error(response, 500, "internal_server_error", "Unexpected API error.");
    }
  });
};

/**
 * Accepts parsed JSON from the shared dispatcher and supports older clients
 * that send JSON text without a recognized Content-Type.
 */
export const readJsonBody = <TBody>(request: VercelRequest): TBody => {
  const body = request.body;

  if (body === undefined || body === null || body === "") {
    return {} as TBody;
  }

  if (typeof body === "string") {
    try {
      return JSON.parse(body) as TBody;
    } catch {
      throw new ApiError(400, "invalid_json", "Request body is not valid JSON.");
    }
  }

  if (typeof body === "object") {
    return body as TBody;
  }

  throw new ApiError(400, "invalid_json", "Request body is not valid JSON.");
};
