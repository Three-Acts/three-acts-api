import { SITE_DOMAIN_ACTIONS, type AddDomainBody, type SetBranchBody, type SiteDomainAction, type SitePublishing } from "../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../services/http.js";
import { requireOperator } from "../../../services/auth/operations.js";
import { reconcileAddress, syncDomainAddress } from "../../../services/publishing/domain-address.js";
import { addDomain, branches, domainAction, removeDomain, setBranch } from "../../../services/publishing/service.js";

/** Vercel gives a catch-all segment as an array; accept a bare string too. */
function segmentsFrom(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((segment): segment is string => typeof segment === "string" && segment.length > 0);
  return typeof raw === "string" ? raw.split("/").filter(Boolean) : [];
}

const isAction = (value: string): value is SiteDomainAction => (SITE_DOMAIN_ACTIONS as readonly string[]).includes(value);

/** Environment-specific routes. Unscoped domain actions remain production-only for older clients. */
export default withApi(["GET", "POST", "DELETE"], async (request, response) => {
  const actor = requireOperator(request, "domains");
  const path = segmentsFrom(request.query.path);
  const scoped = path[0] === "staging" || path[0] === "production";
  const target = path[0] === "staging" ? "staging" : "production";
  const [resource, name, action, ...rest] = scoped ? path.slice(1) : path;
  if (resource === "branches" && scoped && !name) {
    if (request.method === "GET") {
      ok(response, await branches(target));
    } else if (request.method === "POST") {
      const body = readJsonBody<SetBranchBody>(request);
      ok(response, await setBranch(target, body?.branch, body?.version));
    } else throw new ApiError(405, "method_not_allowed", "Use GET or POST for branches.");
    return;
  }
  if (resource !== "domains" || rest.length > 0) throw new ApiError(404, "not_found", "No such publishing route.");

  // A staging change must never rewrite checkout returns or the public directory.
  const sync = (info: SitePublishing, removed?: string) =>
    target === "production" ? syncDomainAddress(actor.id, info, removed) : info;

  if (name === undefined) {
    if (request.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to add a domain.");
    ok(response, await sync(await addDomain(readJsonBody<AddDomainBody>(request)?.name, target)));
    return;
  }

  if (action === undefined) {
    if (request.method !== "DELETE") throw new ApiError(405, "method_not_allowed", "Use DELETE to remove a domain.");
    ok(response, await sync(await removeDomain(name, target), name));
    return;
  }

  if (request.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to run a domain action.");
  if (action === "reconcile" && target === "production") {
    ok(response, await reconcileAddress(actor.id, name));
    return;
  }
  if (!isAction(action)) throw new ApiError(404, "not_found", `Unknown action "${action}".`);
  ok(response, await sync(await domainAction(name, action, target)));
}, "required");
