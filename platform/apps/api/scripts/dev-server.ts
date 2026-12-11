import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL, fileURLToPath } from "node:url";
import { loadEnvFile } from "node:process";
import type { VercelRequest, VercelResponse } from "@vercel/node";

if (process.env.THREE_ACTS_SKIP_LOCAL_ENV !== "1") {
  try {
    loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const port = Number(process.env.PORT ?? 5175);
const host = process.env.HOST ?? "0.0.0.0";

type RouteLoader = () => Promise<{ default: (request: VercelRequest, response: VercelResponse) => unknown }>;

// Vercel resolves each of these to a file under api/ by exact path, with
// `[param]` segments (e.g. `[collectionId]`) matching any single path segment
// and landing in `request.query`. This map stays explicit (no fs scanning) so
// `tsx` can statically resolve every dynamic import below.
const routes = {
  "/api/health": () => import("../api/health"),
  "/api/meta": () => import("../api/meta"),
  "/api/deploy": () => import("../api/deploy"),
  "/api/deploy-status": () => import("../api/deploy-status"),
  "/api/forms/submit": () => import("../api/forms/submit"),
  "/api/auth/sign-up": () => import("../api/auth/sign-up"),
  "/api/auth/sign-in": () => import("../api/auth/sign-in"),
  "/api/auth/sign-out": () => import("../api/auth/sign-out"),
  "/api/auth/session": () => import("../api/auth/session"),
  "/api/auth/account": () => import("../api/auth/account"),
  "/api/auth/invitation": () => import("../api/auth/invitation"),
  "/api/auth/password-reset": () => import("../api/auth/password-reset"),
  "/api/cms/workspaces": () => import("../api/cms/workspaces"),
  "/api/cms/agency/[...path]": () => import("../api/cms/agency/[...path]"),
  "/api/cms/collections": () => import("../api/cms/collections"),
  "/api/cms/collections/[collectionId]/records": () => import("../api/cms/collections/[collectionId]/records"),
  "/api/cms/collections/[collectionId]/records/[recordId]": () =>
    import("../api/cms/collections/[collectionId]/records/[recordId]"),
  "/api/cms/collections/[collectionId]/import": () => import("../api/cms/collections/[collectionId]/import"),
  "/api/cms/collections/[collectionId]/assets/[fieldKey]": () =>
    import("../api/cms/collections/[collectionId]/assets/[fieldKey]"),
  "/api/cms/collections/[collectionId]/status": () => import("../api/cms/collections/[collectionId]/status"),
  "/api/cms/publish": () => import("../api/cms/publish"),
  "/api/cms/publishing": () => import("../api/cms/publishing"),
  "/api/cms/publishing/[...path]": () => import("../api/cms/publishing/[...path]"),
  "/api/cms/people": () => import("../api/cms/people"),
  "/api/cms/people/[...path]": () => import("../api/cms/people/[...path]"),
  "/api/content/collections/[collectionId]/records": () => import("../api/content/collections/[collectionId]/records"),
  "/api/content/project/collections/[collectionId]/records": () => import("../api/content/project/collections/[collectionId]/records"),
  "/api/content/redirects": () => import("../api/content/redirects"),
  "/api/uploads/[...path]": () => import("../api/uploads/[...path]"),
  "/api/shop/products": () => import("../api/shop/products"),
  "/api/shop/products/[slug]": () => import("../api/shop/products/[slug]"),
  "/api/shop/products/[slug]/reviews": () => import("../api/shop/products/[slug]/reviews"),
  "/api/shop/discounts/validate": () => import("../api/shop/discounts/validate"),
  "/api/shop/quote": () => import("../api/shop/quote"),
  "/api/site/features": () => import("../api/site/features"),
  "/api/shop/checkout": () => import("../api/shop/checkout"),
  "/api/shop/orders": () => import("../api/shop/orders"),
  "/api/shop/orders/[orderNumber]": () => import("../api/shop/orders/[orderNumber]")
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

class RequestInputError extends Error {
  constructor(readonly code: "invalid_json" | "invalid_path", message: string, cause: unknown) {
    super(message, { cause });
  }
}

function readRequestTarget(request: IncomingMessage) {
  try {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${host}:${port}`}`);
    return { url, matched: matchRoute(url.pathname) };
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof URIError)) throw error;
    throw new RequestInputError("invalid_path", "Request path is not valid.", error);
  }
}

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  const rawBody = Buffer.concat(chunks).toString("utf8");

  if (!rawBody) {
    return undefined;
  }

  if (request.headers["content-type"]?.includes("application/json")) {
    try {
      return JSON.parse(rawBody) as unknown;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new RequestInputError("invalid_json", "Request body is not valid JSON.", error);
    }
  }

  return rawBody;
};

/**
 * `URLSearchParams` -> query object, keeping repeated keys as arrays the way
 * Vercel's own request.query does (`Object.fromEntries` would silently drop
 * all but the last value for a repeated key).
 */
const buildQuery = (searchParams: URLSearchParams): Record<string, string | string[]> => {
  const query: Record<string, string | string[]> = {};

  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  }

  return query;
};

const createVercelResponse = (response: ServerResponse) => {
  const vercelResponse = {
    status(statusCode: number) {
      response.statusCode = statusCode;
      return vercelResponse;
    },
    setHeader(name: string, value: number | string | readonly string[]) {
      response.setHeader(name, value);
      return vercelResponse;
    },
    json(body: unknown) {
      if (!response.hasHeader("Content-Type")) {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
      }

      response.end(JSON.stringify(body));
      return vercelResponse;
    },
    end(body?: string) {
      response.end(body);
      return vercelResponse;
    }
  };

  return vercelResponse as unknown as VercelResponse;
};

const server = createServer(async (incomingRequest, outgoingResponse) => {
  try {
    const { url: requestUrl, matched } = readRequestTarget(incomingRequest);
    if (!matched) {
      createVercelResponse(outgoingResponse).status(404).json({
        ok: false,
        error: { code: "not_found", message: "API route not found." }
      });
      return;
    }

    const body = await readBody(incomingRequest);
    const request = {
      ...incomingRequest,
      body,
      headers: incomingRequest.headers,
      method: incomingRequest.method,
      // Route params (e.g. collectionId from `[collectionId]`) win over a
      // same-named search param, matching Vercel's own dynamic-route query.
      query: { ...buildQuery(requestUrl.searchParams), ...matched.params },
      url: incomingRequest.url,
      cookies: {}
    } as unknown as VercelRequest;
    const response = createVercelResponse(outgoingResponse);
    const route = await matched.load();

    await route.default(request, response);
  } catch (caughtError) {
    if (outgoingResponse.headersSent) {
      console.error(caughtError);
      return;
    }

    outgoingResponse.setHeader("Content-Type", "application/json; charset=utf-8");

    if (caughtError instanceof RequestInputError) {
      outgoingResponse.statusCode = 400;
      outgoingResponse.end(
        JSON.stringify({
          ok: false,
          error: {
            code: caughtError.code,
            message: caughtError.message
          }
        })
      );
      return;
    }

    console.error(caughtError);
    outgoingResponse.statusCode = 500;
    outgoingResponse.end(
      JSON.stringify({
        ok: false,
        error: {
          code: "internal_server_error",
          message: "Unexpected API error."
        }
      })
    );
  }
});

server.listen(port, host, () => {
  const bound = server.address();
  const listeningPort = typeof bound === "object" && bound !== null ? bound.port : port;
  console.log(`API dev server listening on http://localhost:${listeningPort}`);
});
