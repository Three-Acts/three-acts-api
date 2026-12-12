import { SITE_DOMAIN_ACTIONS, type AddDomainBody, type SiteDomainAction } from "../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../services/http.js";
import { requireOperator } from "../../../services/auth/operations.js";
import { addDomain, domainAction, removeDomain } from "../../../services/publishing/service.js";
import { reconcileAddress, syncDomainAddress } from "../../../services/publishing/domain-address.js";

/** Vercel gives a catch-all segment as an array; accept a bare string too. */
function segmentsFrom(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((segment): segment is string => typeof segment === "string" && segment.length > 0);
  return typeof raw === "string" ? raw.split("/").filter(Boolean) : [];
}

const isAction = (value: string): value is SiteDomainAction => (SITE_DOMAIN_ACTIONS as readonly string[]).includes(value);

/**
 * POST   /api/cms/publishing/domains                 body AddDomainBody -> SitePublishing
 * DELETE /api/cms/publishing/domains/:name           -> SitePublishing
 * POST   /api/cms/publishing/domains/:name/:action   -> SitePublishing (primary | verify | reconcile)
 */
export default withApi(["POST", "DELETE"], async (request, response) => {
  const actor = requireOperator(request, "domains");
  const [resource, name, action, ...rest] = segmentsFrom(request.query.path);
  if (resource !== "domains" || rest.length > 0) throw new ApiError(404, "not_found", "No such publishing route.");

  if (name === undefined) {
    if (request.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to add a domain.");
    ok(response, await syncDomainAddress(actor.id, await addDomain(readJsonBody<AddDomainBody>(request).name)));
    return;
  }

  if (action === undefined) {
    if (request.method !== "DELETE") throw new ApiError(405, "method_not_allowed", "Use DELETE to remove a domain.");
    ok(response, await syncDomainAddress(actor.id, await removeDomain(name), name));
    return;
  }

  if (request.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to run a domain action.");
  if (action === "reconcile") {
    ok(response, await reconcileAddress(actor.id, name));
    return;
  }
  if (!isAction(action)) throw new ApiError(404, "not_found", `Unknown action "${action}".`);
  ok(response, await syncDomainAddress(actor.id, await domainAction(name, action)));
}, "required");
