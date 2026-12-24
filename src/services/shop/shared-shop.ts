import { capturePlan } from "../automation/config.js";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { CmsError } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { requestScope, type Scope } from "../workspaces.js";

/**
 * A shared site's products, orders, customers and payments live in a private
 * schema of the agency's database. The REST API can't reach that schema, so
 * the usual client's requests are translated into `source_shop` calls. The
 * database finds the schema from the request's own workspace and site and
 * checks the editor's access again.
 *
 * Only the requests this API makes are translated. Anything else is refused
 * before it is sent.
 */
type Json = Record<string, unknown>;
type Condition = { and: Condition[] } | { or: Condition[] } | { column: string; path?: string; op: string; value?: string; values?: string[]; not?: boolean };
type ShopCall = { operation: "select" | "insert" | "update" | "delete" | "call"; input: Json };
type ShopResult = { data: unknown; total?: number | null };

const APPLY_MIGRATIONS = "Shops aren’t installed in the shared database. Apply schema/shared/006_shops.sql and 007_shop_template.sql, then try again.";

function unsupported(detail: string): never {
  throw new Error(`Shared shops don’t support this request: ${detail}.`);
}

function agencyClient(): SupabaseClient {
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new CmsError("unavailable", "The shared website database is unavailable.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** `name` or `published_data->>slug`. The database checks the name against the table's columns. */
function readColumn(text: string, arrow: "->" | "->>"): { column: string; path?: string } {
  const [, column, found, path] = /^([a-z][a-z0-9_]*)(?:(->>?)([A-Za-z][A-Za-z0-9]*))?$/.exec(text) ?? unsupported(`the column ${text}`);
  if (found && found !== arrow) unsupported(`the column ${text}`);
  return { column, ...(path && { path }) };
}

/** Splits on commas outside a quoted value. A backslash keeps the next character. */
function splitList(text: string): string[] {
  const items: string[] = [];
  let item = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "\\" && index + 1 < text.length) item += character + text[index += 1];
    else if (character === "," && !quoted) {
      items.push(item);
      item = "";
    } else {
      // Quotes only delimit a whole value. Inside one they are ordinary text.
      if (character === '"') quoted = quoted ? index + 1 < text.length && text[index + 1] !== "," : /^(?:[^."]+\.(?:not\.)?[a-z]+\.)?$/.test(item);
      item += character;
    }
  }
  return [...items, item];
}

const unquote = (text: string) => /^".*"$/s.test(text) ? text.slice(1, -1).replace(/\\(.)/gs, "$1") : text;

/** One `operator.value` filter, e.g. `eq.paid`, `not.is.null` or `in.(a,b)`. */
function readFilter(name: string, text: string): Condition {
  const target = readColumn(name, "->>");
  const not = text.startsWith("not.") ? { not: true } : {};
  const [, op, value] = /^([a-z]+)\.(.*)$/s.exec(not.not ? text.slice(4) : text) ?? unsupported("a filter");
  if (op === "is" && value === "null") return { ...target, ...not, op: "null" };
  if (op === "in" && /^\(.*\)$/s.test(value)) {
    const list = value.slice(1, -1);
    return { ...target, ...not, op, values: list ? splitList(list).map(unquote) : [] };
  }
  // PostgREST reads `*` as the pattern wildcard too.
  if (op === "ilike") return { ...target, ...not, op, value: value.replaceAll("*", "%") };
  if (op === "eq" || op === "lte") return { ...target, ...not, op, value };
  return unsupported(`the filter ${op}`);
}

/** `(a.ilike.%x%,b.eq.y)`. Nested groups aren't used on shop tables. */
function readAlternatives(text: string): Condition {
  if (!/^\(.+\)$/s.test(text)) unsupported("a filter group");
  return { or: splitList(text.slice(1, -1)).map((item) => {
    const [, column, filter] = /^([^.(]+)\.(.*)$/s.exec(item) ?? unsupported("a nested filter group");
    const [, operator, quoted] = /^((?:not\.)?[a-z]+\.)(".*")$/s.exec(filter) ?? [];
    // Outside quotes, an escaped comma belongs to the value. Other escapes are the pattern's own.
    return readFilter(column, operator ? operator + unquote(quoted) : filter.replaceAll("\\,", ","));
  }) };
}

function readOrder(text: string) {
  return text.split(",").map((item) => {
    const [name, direction, nulls, extra] = item.split(".");
    if ((direction !== "asc" && direction !== "desc") || extra !== undefined || (nulls && nulls !== "nullsfirst" && nulls !== "nullslast")) unsupported("this order");
    return { ...readColumn(name, "->"), ascending: direction === "asc", ...(nulls && { nulls: nulls === "nullsfirst" ? "first" : "last" }) };
  });
}

/** The same request, as one call on the website's own shop. */
export function translateShopRequest(method: string, url: URL, headers: Headers, body: unknown): ShopCall {
  const [, resource, name] = /^\/rest\/v1\/(rpc\/)?([a-z][a-z0-9_]*)$/.exec(url.pathname) ?? unsupported(url.pathname);
  if (resource) {
    if (method !== "POST" || url.search) unsupported("this function call");
    return { operation: "call", input: { name, arguments: body ?? {} } };
  }
  const prefer = (headers.get("prefer") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  for (const item of prefer) if (!["return=representation", "return=minimal", "count=exact"].includes(item)) unsupported(`the preference ${item}`);

  const input: Json = { table: name };
  const where: Condition[] = [];
  for (const [key, value] of url.searchParams) {
    if (key === "select") {
      const columns = value.split(",");
      input.select = value === "*" ? columns : columns.map((column) => readColumn(column, "->").path ? unsupported("a computed column") : column);
    } else if (key === "order") input.order = readOrder(value);
    else if (key === "limit" || key === "offset") input[key] = /^\d+$/.test(value) ? Number(value) : unsupported(key);
    else if (key === "or") where.push(readAlternatives(value));
    else if (key === "columns") continue; // The rows name them already.
    else if (["and", "on_conflict", "not.or", "not.and"].includes(key)) unsupported(key);
    else where.push(readFilter(key, value));
  }
  if (where.length) input.where = where;
  if (headers.get("accept")?.includes("vnd.pgrst.object")) input.single = true;

  if (method === "GET" || method === "HEAD") {
    if (prefer.includes("count=exact")) input.count = true;
    if (method === "HEAD") input.head = true;
    else input.select ??= ["*"];
    return { operation: "select", input };
  }
  if (input.order || input.limit !== undefined || input.offset !== undefined) unsupported("a limited change");
  if (prefer.includes("return=representation")) input.select ??= ["*"];
  else delete input.select;
  if (method === "POST") {
    if (where.length) unsupported("a filtered insert");
    return { operation: "insert", input: { ...input, rows: Array.isArray(body) ? body : [body] } };
  }
  if (method === "PATCH") return { operation: "update", input: { ...input, values: body } };
  if (method === "DELETE") return { operation: "delete", input };
  return unsupported(method);
}

const json = (body: unknown, status: number, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

async function shopFetch(scope: Scope, address: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  let translated: ShopCall;
  try {
    if (address instanceof Request || (init.body != null && typeof init.body !== "string")) unsupported("this request format");
    translated = translateShopRequest(method, new URL(address), new Headers(init.headers), init.body ? JSON.parse(init.body as string) : undefined);
  } catch (error) {
    // An answer rather than a network failure, which the client would retry.
    return json({ code: "shop_unsupported", message: (error as Error).message, details: null, hint: null }, 400);
  }
  const { operation, input } = translated;
  // The scope belongs to whoever asked for this client. The editor may be verified after that.
  const { workspace, site, editor } = scope;
  if (site.archived) input.archived = true;
  const signal = init.signal ?? AbortSignal.timeout(8000);
  const routes = site.archived ? undefined : operation === "call" && input.name === "register_shop_customer" ? capturePlan(scope, "account.created")
    : operation === "call" && input.name === "finance_settle_checkout" ? capturePlan(scope, "order.paid") : undefined;
  const { data, error, status } = await agencyClient().rpc(routes ? "source_shop_notify" : "source_shop", {
    ...(routes && { routes }),
    ws: workspace.key, website: site.slug, actor_id: editor?.id ?? null, session_nonce: editor?.sessionVersion ?? null, operation, input
  }).abortSignal(signal);
  if (error) {
    if (error.code === "PGRST202" || error.code === "PT503") console.error(`[shop] ${APPLY_MIGRATIONS}`);
    // The client repeats a read after a 503. Only an unanswered request is worth repeating.
    const answered = Boolean(error.code) || signal.aborted;
    return json({ code: error.code, message: error.message, details: error.details ?? null, hint: error.hint ?? null }, status === 503 && answered ? 500 : status >= 400 ? status : answered ? 500 : 503);
  }
  const result = data as ShopResult;
  const rows = result.data;
  if (operation === "call") return rows === null ? new Response(null, { status: 204 }) : json(rows, 200);
  const range = { "Content-Range": `*/${result.total ?? "*"}` };
  if (method === "HEAD") return new Response(null, { status: 200, headers: range });
  if (!Array.isArray(rows)) return new Response(null, { status: operation === "insert" ? 201 : 204, headers: range });
  if (!input.single) return json(rows, operation === "insert" ? 201 : 200, range);
  if (rows.length === 1) return json(rows[0], 200, range);
  return json({ code: "PGRST116", message: "Cannot coerce the result to a single JSON object", details: `The result contains ${rows.length} rows`, hint: null }, 406);
}

const clients = new WeakMap<Scope, SupabaseClient>();

/**
 * The client for the current site's own shop, or `null` when it has none. It
 * keeps the scope it was made for, so it can't follow a request to another site.
 */
export function sharedShopClient(): SupabaseClient | null {
  const scope = requestScope();
  if (!scope.site.shop) return null;
  let client = clients.get(scope);
  if (!client) {
    // The address and key are placeholders. No request leaves through them.
    client = createClient("https://shop.invalid", "shop", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (address, init) => shopFetch(scope, address, init) }
    });
    clients.set(scope, client);
  }
  return client;
}

/** Tells an editor what is wrong when the database refuses the whole shop, rather than one record. */
export function shopError(error: unknown): unknown {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "PGRST202" || code === "PT503") return new CmsError("unavailable", APPLY_MIGRATIONS);
  if (code === "PT403" || code === "42501") return new ApiError(403, "forbidden", "Site access was revoked.");
  if (code === "PT404") return new ApiError(404, "not_found", "Site unavailable.");
  return error;
}

/** Creates the site's shop. Safe to repeat. The database checks that this person administers the site. */
export async function installShop(workspaceKey: string, siteSlug: string, person: { id: string; sessionVersion?: string }): Promise<void> {
  const { data, error } = await agencyClient().rpc("source_shop_install", {
    ws: workspaceKey, website: siteSlug, actor_id: person.id, session_nonce: person.sessionVersion ?? null
  }).abortSignal(AbortSignal.timeout(20_000));
  if (!error && data?.installed === true) return;
  if (error?.code === "PGRST202" || error?.code === "PT503") throw new ApiError(503, "shops_not_installed", APPLY_MIGRATIONS);
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "A site administrator must turn on the shop.");
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Site unavailable.");
  throw new ApiError(503, "shop_install_failed", "The shop couldn’t be created, so nothing was turned on. Try again.");
}
