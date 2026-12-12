import { ok, withApi } from "../../services/http.js";
import { publicationMarker } from "../../services/publishing/revision.js";

/** A public revision marker for static builds. No draft or user data. */
export default withApi(["GET"], async (_request, response) => {
  ok(response, await publicationMarker());
}, "required");
