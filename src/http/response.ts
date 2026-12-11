import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleOptions } from "../services/cors.js";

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

/** Platform response envelope, CORS and method handling without any tenant or storage dependency. */
export function withMethods(methods: readonly string[], handler: ApiHandler): ApiHandler {
  return (request, response) => {
    if (handleOptions(request, response)) return;
    if (!request.method || !methods.includes(request.method)) {
      response.setHeader("Allow", [...methods, "OPTIONS"].join(", "));
      error(response, 405, "method_not_allowed", "Method not allowed.");
      return;
    }
    return handler(request, response);
  };
}
