import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { SiteFeature } from "@three-acts/platform-contracts/site";
import { isAgencyError } from "@three-acts/agency";
import { isCmsError } from "@three-acts/cms-schema";
import { applyCors, handleOptions } from "./cors";
import { withWorkspace } from "./workspaces";
import { requireFeature } from "./features";

export type ApiSuccess<TData> = {
  ok: true;
  data: TData;
};

export type ApiFailure = {
  ok: false;
  error: {
    code: string;
    message: string;
    /** Extra machine-readable failure detail (e.g. a per-field validation error map). Omitted when there isn't any. */
    details?: unknown;
  };
};

export type ApiResponse<TData> = ApiSuccess<TData> | ApiFailure;

export type ApiHandler = (
  request: VercelRequest,
  response: VercelResponse
) => void | Promise<void>;

/**
 * Intentional, client-facing API error. Handlers and `_lib` helpers throw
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

export const json = <TData>(
  response: VercelResponse,
  status: number,
  body: ApiResponse<TData>
) => {
  response.status(status).json(body);
};

export const ok = <TData>(response: VercelResponse, data: TData) => {
  json(response, 200, { ok: true, data });
};

export const error = (
  response: VercelResponse,
  status: number,
  code: string,
  message: string,
  details?: unknown
) => {
  json(response, status, {
    ok: false,
    error: details === undefined ? { code, message } : { code, message, details }
  });
};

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
  workspace?: "required" | "optional",
  feature?: SiteFeature
): ApiHandler => {
  return async (request, response) => {
    if (handleOptions(request, response)) {
      return;
    }

    applyCors(request, response);

    if (!request.method || !methods.includes(request.method)) {
      response.setHeader("Allow", [...methods, "OPTIONS"].join(", "));
      error(response, 405, "method_not_allowed", "Method not allowed.");
      return;
    }

    try {
      if (workspace || feature) {
        response.setHeader("Cache-Control", "no-store");
        await withWorkspace(request, workspace !== "optional", () => {
          if (feature) requireFeature(feature);
          return handler(request, response);
        });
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
  };
};

/**
 * Parses a request body that may arrive as an already-parsed object (Vercel's
 * default JSON parsing) or as a raw string (the local dev server, or a client
 * that sent a body without a recognized Content-Type). Mirrors `contact.ts`'s
 * `parseBody`, generalized for the CMS routes.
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
