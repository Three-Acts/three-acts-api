import { requireShopWriteOwner } from "../../services/shop/project-shop.js";
import { ok, withApi } from "../../services/http.js";
import { requireFeature } from "../../services/features.js";
import { requireAuth } from "../../services/auth.js";
import { listPeople } from "../../services/people/service.js";

/** GET /api/cms/people -> SitePerson[] (the site's accounts, newest first) */
export default withApi(["GET"], async (request, response) => {
  requireAuth(request);
  requireFeature("auth");
  requireShopWriteOwner();
  ok(response, await listPeople());
}, "required");
