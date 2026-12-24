import { type IncomingMessage, ServerResponse } from "node:http";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { maxPaymentMessageBytes, paymentNoticePath } from "../contracts/commerce/website-payments.js";
import legacyHealth from "../services/enquiry/legacy-health.js";
import { error as sendError } from "./response.js";

type RouteLoader = () => Promise<{ default: (request: VercelRequest, response: VercelResponse) => unknown }>;

// The canonical route table serves the hosted and local APIs.
const routes = {
  "/api/health": () => import("../routes/health.js"),
  "/api/platform-health": () => import("../routes/health.js"),
  "/api/enquiries": () => import("../routes/enquiries.js"),
  "/api/mcp": () => import("../routes/mcp.js"),
  "/api/meta": () => import("../routes/meta.js"),
  "/api/deploy": () => import("../routes/deploy.js"),
  "/api/deploy-status": () => import("../routes/deploy-status.js"),
  "/api/cron/publish": () => import("../routes/cron/publish.js"),
  "/api/cron/automations": () => import("../routes/cron/automations.js"),
  "/api/cron/payments": () => import("../routes/cron/payments.js"),
  "/api/forms/definitions": () => import("../routes/forms/definitions.js"),
  "/api/cms/form-builder": () => import("../routes/cms/form-builder.js"),
  "/api/forms/submit": () => import("../routes/forms/submit.js"),
  "/api/forms/brief/[recordId]": () => import("../routes/forms/brief.js"),
  "/api/auth/sign-up": () => import("../routes/auth/sign-up.js"),
  "/api/auth/sign-in": () => import("../routes/auth/sign-in.js"),
  "/api/auth/sign-out": () => import("../routes/auth/sign-out.js"),
  "/api/auth/session": () => import("../routes/auth/session.js"),
  "/api/auth/access": () => import("../routes/auth/access.js"),
  "/api/auth/resources/[key]": () => import("../routes/auth/resources/[key].js"),
  "/api/auth/account": () => import("../routes/auth/account.js"),
  "/api/auth/training/[resource]": () => import("../routes/auth/training/[resource].js"),
  "/api/auth/invitation": () => import("../routes/auth/invitation.js"),
  "/api/auth/password-reset": () => import("../routes/auth/password-reset.js"),
  "/api/auth/editor-recovery": () => import("../routes/auth/editor-recovery.js"),
  "/api/auth/editor-password": () => import("../routes/auth/editor-password.js"),
  "/api/cms/media/private": () => import("../routes/cms/media/private.js"),
  "/api/cms/media/uses": () => import("../routes/cms/media/uses.js"),
  "/api/cms/media/private/[fileId]": () => import("../routes/cms/media/private/[fileId].js"),
  "/api/cms/workspaces": () => import("../routes/cms/workspaces.js"),
  "/api/cms/agency/[...path]": () => import("../routes/cms/agency/[...path].js"),
  "/api/cms/collections": () => import("../routes/cms/collections.js"),
  "/api/cms/collections/[collectionId]/records": () => import("../routes/cms/collections/[collectionId]/records.js"),
  "/api/cms/collections/[collectionId]/records/[recordId]": () =>
    import("../routes/cms/collections/[collectionId]/records/[recordId].js"),
  "/api/cms/collections/[collectionId]/records/[recordId]/redirect": () =>
    import("../routes/cms/collections/[collectionId]/records/[recordId]/redirect.js"),
  "/api/cms/collections/[collectionId]/records/[recordId]/history": () =>
    import("../routes/cms/collections/[collectionId]/records/[recordId]/history.js"),
  "/api/cms/collections/[collectionId]/import": () => import("../routes/cms/collections/[collectionId]/import.js"),
  "/api/cms/collections/[collectionId]/assets/[fieldKey]": () =>
    import("../routes/cms/collections/[collectionId]/assets/[fieldKey].js"),
  "/api/cms/collections/[collectionId]/status": () => import("../routes/cms/collections/[collectionId]/status.js"),
  "/api/cms/preview": () => import("../routes/cms/preview.js"),
  "/api/cms/history": () => import("../routes/cms/history.js"),
  "/api/cms/publish": () => import("../routes/cms/publish.js"),
  "/api/cms/local-release": () => import("../routes/cms/local-release.js"),
  "/api/cms/schedules": () => import("../routes/cms/schedules.js"),
  "/api/cms/publishing": () => import("../routes/cms/publishing.js"),
  "/api/cms/publishing/[...path]": () => import("../routes/cms/publishing/[...path].js"),
  "/api/cms/site-services": () => import("../routes/cms/site-services.js"),
  "/api/cms/members": () => import("../routes/cms/members.js"),
  "/api/cms/member-policy": () => import("../routes/cms/member-policy.js"),
  "/api/cms/live": () => import("../routes/cms/live.js"),
  "/api/cms/activity": () => import("../routes/cms/activity.js"),
  "/api/cms/people": () => import("../routes/cms/people.js"),
  "/api/cms/people/[...path]": () => import("../routes/cms/people/[...path].js"),
  "/api/content/collections/[collectionId]/records": () => import("../routes/content/collections/[collectionId]/records.js"),
  "/api/content/project/collections/[collectionId]/records": () => import("../routes/content/project/collections/[collectionId]/records.js"),
  "/api/content/redirects": () => import("../routes/content/redirects.js"),
  "/api/uploads/[...path]": () => import("../routes/uploads/[...path].js"),
  "/api/shop/products": () => import("../routes/shop/products.js"),
  "/api/shop/cart": () => import("../routes/shop/cart.js"),
  "/api/shop/products/[slug]": () => import("../routes/shop/products/[slug].js"),
  "/api/shop/products/[slug]/reviews": () => import("../routes/shop/products/[slug]/reviews.js"),
  "/api/shop/discounts/validate": () => import("../routes/shop/discounts/validate.js"),
  "/api/shop/quote": () => import("../routes/shop/quote.js"),
  "/api/site/subscriptions": () => import("../routes/site/subscriptions.js"),
  "/api/site/live/[key]": () => import("../routes/site/live/[key].js"),
  "/api/site/staging": () => import("../routes/site/staging.js"),
  "/api/site/media": () => import("../routes/site/media.js"),
  "/api/site/revision": () => import("../routes/site/revision.js"),
  "/api/site/readiness": () => import("../routes/site/readiness.js"),
  "/api/finance/recovery": () => import("../routes/finance/recovery.js"),
  "/api/site/features": () => import("../routes/site/features.js"),
  "/api/shop/checkout/status": () => import("../routes/shop/checkout/status.js"),
  [paymentNoticePath]: () => import("../routes/finance/payments/notice.js"),
  "/api/finance/resolve": () => import("../routes/finance/resolve.js"),
  "/api/finance/reconcile": () => import("../routes/finance/reconcile.js"),
  "/api/shop/checkout": () => import("../routes/shop/checkout.js"),
  "/api/shop/orders": () => import("../routes/shop/orders.js"),
  "/api/shop/orders/[orderNumber]": () => import("../routes/shop/orders/[orderNumber].js")
} satisfies Record<string, RouteLoader>;

type CompiledRoute = {
  regex: RegExp;
  paramNames: string[];
  catchAllParams: Set<string>;
  load: RouteLoader;
};

// `[param]` matches exactly one path segment; `[...param]` (a catch-all, e.g.
// `/api/uploads/[...path]`) greedily matches the rest of the path and lands
// in `request.query[param]` as an array of segments, mirroring how Vercel
// resolves the same file-based pattern in production.
const dynamicSegment = /^\[(\.\.\.)?(.+)\]$/;

/** Turns a route pattern like `/api/cms/collections/[collectionId]/records` into a matcher + its param names. */
function compileRoute(pattern: string, load: RouteLoader): CompiledRoute {
  const paramNames: string[] = [];
  const catchAllParams = new Set<string>();

  const regexSegments = pattern
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      const dynamicMatch = segment.match(dynamicSegment);
      if (dynamicMatch) {
        const isCatchAll = Boolean(dynamicMatch[1]);
        const name = dynamicMatch[2];
        paramNames.push(name);
        if (isCatchAll) {
          catchAllParams.add(name);
          return "(.+)";
        }
        return "([^/]+)";
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    });

  return {
    regex: new RegExp(`^/${regexSegments.join("/")}/?$`),
    paramNames,
    catchAllParams,
    load
  };
}

const compiledRoutes = Object.entries(routes).map(([pattern, load]) => compileRoute(pattern, load));

/** First matching route for `pathname`, plus the dynamic segment values extracted from it (catch-all segments become string arrays, like Vercel's). */
function matchRoute(pathname: string): { load: RouteLoader; params: Record<string, string | string[]> } | undefined {
  for (const route of compiledRoutes) {
    const match = route.regex.exec(pathname);
    if (!match) {
      continue;
    }

    const params: Record<string, string | string[]> = {};
    route.paramNames.forEach((name, index) => {
      const raw = decodeURIComponent(match[index + 1]);
      params[name] = route.catchAllParams.has(name) ? raw.split("/").filter(Boolean) : raw;
    });

    return { load: route.load, params };
  }

  return undefined;
}

// Allow a full 4 MiB asset as base64 JSON in the standalone/local API.
const requestBodyLimit = 6 * 1024 * 1024;
const defaultLegacyHost = "api.threeacts.dev";
const pathBase = "http://request.three-acts.internal";

class RequestInputError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

function readTarget(request: IncomingMessage) {
  try {
    const url = new URL(request.url ?? "/", pathBase);
    return { url, match: matchRoute(url.pathname) };
  } catch (cause) {
    if (!(cause instanceof TypeError || cause instanceof URIError)) throw cause;
    throw new RequestInputError(400, "invalid_path", "Request path is not valid.", { cause });
  }
}

async function readRawBody(request: IncomingMessage, limit = requestBodyLimit): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;

  // Vercel's Node helper may replay a previously buffered request through
  // data/end events. The local Node server delivers the original stream.
  return new Promise((resolve, reject) => {
    request.on("data", (value: Buffer | string) => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      bytes += chunk.byteLength;
      if (bytes <= limit) chunks.push(chunk);
    });
    request.once("error", reject);
    request.once("end", () => {
      if (bytes > limit) {
        reject(new RequestInputError(413, "request_too_large", "Request body is too large."));
        return;
      }
      resolve(Buffer.concat(chunks, bytes));
    });
  });
}

function decodeBody(raw: Buffer, contentType: string | undefined) {
  if (!raw.length) return undefined;
  const text = raw.toString("utf8");
  if (contentType?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return text;
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new RequestInputError(400, "invalid_json", "Request body is not valid JSON.", { cause });
  }
}

function queryFor(searchParams: URLSearchParams) {
  const query: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  }
  return query;
}

function responseFor(raw: ServerResponse) {
  // Use hosted helpers when present. The Node development server requires
  // only the status/json methods in addition to native ServerResponse.
  const response = raw as VercelResponse;
  response.status ??= (status: number) => {
    response.statusCode = status;
    return response;
  };
  response.json ??= (body: unknown) => {
    if (!response.hasHeader("Content-Type")) {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    response.end(JSON.stringify(body));
    return response;
  };
  return response;
}

function isLegacyHealth(request: IncomingMessage, pathname: string): boolean {
  if (pathname !== "/api/health" && pathname !== "/api/health/") return false;
  const host = request.headers.host?.toLowerCase().replace(/:\d+$/, "");
  const aliases = process.env.ENQUIRY_LEGACY_HEALTH_HOSTS?.split(",").map((value) => value.trim().toLowerCase()) ?? [];
  return host === defaultLegacyHost || Boolean(host && aliases.includes(host));
}

/** Run the same route matching, request parsing and response adaptation on both hosts. */
export async function dispatch(incoming: IncomingMessage, outgoing: ServerResponse) {
  const response = responseFor(outgoing);
  try {
    const { url, match } = readTarget(incoming);
    if (isLegacyHealth(incoming, url.pathname)) {
      legacyHealth(incoming, response);
      return;
    }
    if (!match) {
      sendError(response, 404, "not_found", "API route not found.");
      return;
    }

    let body: unknown;
    if (incoming.method !== "GET" && incoming.method !== "HEAD" && incoming.method !== "OPTIONS") {
      const path = url.pathname.replace(/\/$/, "");
      const signedMessage = path === paymentNoticePath || path === "/api/site/subscriptions";
      const limit = path === "/api/cms/preview" ? 4096 : signedMessage ? maxPaymentMessageBytes : requestBodyLimit;
      const raw = await readRawBody(incoming, limit);
      if (path === "/api/enquiries") {
        body = raw.toString("utf8");
      } else if (signedMessage) {
        body = raw;
      } else {
        body = decodeBody(raw, incoming.headers["content-type"]);
      }
    }

    const request = Object.assign(incoming, {
      body,
      // Captures take precedence over caller-controlled search parameters.
      query: Object.assign(queryFor(url.searchParams), match.params)
    }) as VercelRequest;
    const route = await match.load();
    await route.default(request, response);
  } catch (error) {
    if (response.headersSent) {
      console.error(error);
      return;
    }
    if (error instanceof RequestInputError) {
      sendError(response, error.status, error.code, error.message);
      return;
    }
    console.error(error);
    sendError(response, 500, "internal_server_error", "Unexpected API error.");
  }
}

/** Run a hosted MCP tool through the same authenticated management routes as
 * stdio. Never resolve a caller-provided Host header or forward a session to
 * another deployment. Only JSON management endpoints are reachable here. */
export async function invokeManagement(url: URL, init: RequestInit): Promise<Response> {
  const match = matchRoute(url.pathname);
  if (!match || !/^\/api\/(cms\/|deploy(?:-status)?$)/.test(url.pathname)) throw new Error("Invalid management route.");
  const request = {
    method: init.method, url: url.pathname + url.search, headers: Object.fromEntries(new Headers(init.headers)),
    query: Object.assign(queryFor(url.searchParams), match.params),
    body: typeof init.body === "string" ? JSON.parse(init.body) : undefined
  } as VercelRequest;
  const response = responseFor(new ServerResponse(request));
  let result: unknown;
  response.json = (data: unknown) => {
    result = data;
    return response;
  };
  const route = await match.load();
  await route.default(request, response);
  return Response.json(result, { status: response.statusCode });
}
