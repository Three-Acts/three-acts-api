import { withApi } from "../../../services/http.js";
import { AGENCY_METHODS, handleAgencyRequest } from "../../../services/agency/routes.js";

/** Vercel gives a catch-all segment as an array; accept a bare string too. */
function segmentsFrom(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((segment): segment is string => typeof segment === "string" && segment.length > 0);
  return typeof raw === "string" ? raw.split("/").filter(Boolean) : [];
}

/** /api/cms/agency/* — see `_lib/agency/routes.ts` for the routes. */
export default withApi(AGENCY_METHODS, (request, response) => handleAgencyRequest(request, response, segmentsFrom(request.query.path)));
