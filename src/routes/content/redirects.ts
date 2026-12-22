import { ok, withApi } from "../../services/http.js";
import { liveRedirects } from "../../services/cms/redirects.js";

/** Keep the default no-store policy. A rebuild immediately after a slug
 * change must see the redirect for the current revision. */
export default withApi(["GET"], async (_request, response) => {
  ok(response, { redirects: await liveRedirects() });
}, "required");
