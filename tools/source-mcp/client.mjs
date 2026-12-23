import { z } from "zod";

export const slug = z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const site = { workspace: slug, site: slug };
export const page = { limit: z.int().min(1).max(100).optional(), offset: z.int().min(0).max(1000000).optional() };
export const confirm = { confirm: z.literal(true).describe("Only after the user authorizes this specific action.") };
export const modified = z.string().min(1).max(64).describe("Exact modifiedAt from the latest read. Refresh after a conflict.");
export const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/).refine(k => !Object.hasOwn(Object.prototype, k) && k !== "prototype");
/** Ends every preview of a long value. A write that carries it is refused. */
export const shortened = "[shortened by Source";
export const values = z.record(key, z.unknown()).refine(v => Object.keys(v).length > 0, "Supply field values.")
  .refine(v => !JSON.stringify(v).includes(shortened),
    "A value is a shortened preview, not the stored text. Read the record with get_item and send the full value.");
export const cms = "/api/cms";

export class SourceError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.result = { status, code, message, details };
  }
}

export function registerTools(server, { token, origin: base, transport }) {
  if (!token) throw new Error("Provide a Source CMS session in SOURCE_SESSION_TOKEN.");
  const origin = new URL(base);
  if (origin.username || origin.password || (origin.protocol !== "https:" &&
    !(origin.protocol === "http:" && origin.hostname === "127.0.0.1"))) {
    throw new Error("Use HTTPS or a local development API.");
  }

  // Paths are built by the tool implementations. Never forward a bearer on
  // redirects, signed media uploads or to a URL provided by a tool caller.
  async function request(scope, path, method = "GET", body, query = {}) {
    const url = new URL(path, origin.origin);
    if (url.origin !== origin.origin || !url.pathname.startsWith("/api/")) throw new Error("Invalid API path.");
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const res = await transport(url, {
      method, redirect: "error", // Image imports fetch every file and update imports save row by row.
      signal: AbortSignal.timeout(body?.downloadImages || body?.match ? 150000 : method === "POST" && /\/(sites|provision)$/.test(path) ? 90000 : 30000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json",
        ...(scope && { "X-Workspace": scope.workspace, "X-Site": scope.site }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || result?.ok !== true) {
      const error = result?.error;
      throw new SourceError(error?.code ?? "api_error", error?.message ?? "Invalid API response.", res.status, error?.details);
    }
    return result.data;
  }

  function register(readOnlyHint, destructiveHint) {
    return (name, description, shape, run) => server.registerTool(name, {
      description, inputSchema: z.strictObject(shape),
      annotations: { readOnlyHint, destructiveHint, openWorldHint: true }
    }, async args => {
      const send = (isError, value) => ({
        isError, content: [{ type: "text", text: JSON.stringify(value ?? null).replaceAll(token, "[redacted]") }]
      });
      try {
        return send(false, await run(args));
      } catch (error) {
        return send(true, error instanceof SourceError ? error.result :
          { code: "request_failed", message: "Source request failed. Check the connection and refresh state before retrying a write." });
      }
    });
  }
  return { request, read: register(true, false), create: register(false, false), change: register(false, true) };
}
