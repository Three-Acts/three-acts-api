import { hasSiteFeatureConfiguration } from "../../services/features.js";
import { ok, withApi } from "../../services/http.js";
import { listLiveProducts } from "../../services/shop/catalogue.js";
import { workspacesEnabled } from "../../services/workspaces.js";

/**
 * GET /api/shop/products -> { products: Product[] }
 *
 * Public (no auth): every live product (published, not discontinued).
 * Cacheable like the other public content routes.
 */
export default withApi(["GET"], async (_request, response) => {
  if (!workspacesEnabled() && !hasSiteFeatureConfiguration()) response.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  ok(response, { products: await listLiveProducts() });
}, "required", "commerce");
