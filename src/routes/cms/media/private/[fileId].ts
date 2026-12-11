import { ApiError, ok, withApi } from "../../../../services/http.js";
import { parsePrivateAssetId, privateAssetsForEditor } from "../../../../services/media/private-assets.js";

export default withApi(["GET", "DELETE"], async (request, response) => {
  const store = privateAssetsForEditor(request);
  if (!store) throw new ApiError(404, "private_media_unavailable", "Private files are unavailable for this website.");
  const asset = parsePrivateAssetId(request.query.fileId);
  if (request.method === "DELETE") {
    await store.delete(asset);
    ok(response, { deleted: true });
    return;
  }
  ok(response, await store.download(asset));
}, "required");
