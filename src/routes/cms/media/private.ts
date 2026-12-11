import { ApiError, json, ok, readJsonBody, withApi } from "../../../services/http.js";
import { parsePrivateAssetId, privateAssetsForEditor, readPrivateAssetUpload } from "../../../services/media/private-assets.js";

export default withApi(["GET", "POST"], async (request, response) => {
  const store = privateAssetsForEditor(request);
  if (request.method === "GET") {
    if (!store) {
      ok(response, { available: false });
      return;
    }
    if (request.query.availability === "1") {
      ok(response, { available: true, assets: [] });
      return;
    }
    const cursor = request.query.cursor === undefined ? undefined : parsePrivateAssetId(request.query.cursor).id;
    ok(response, await store.list(cursor));
    return;
  }
  if (!store) throw new ApiError(404, "private_media_unavailable", "Private files are unavailable for this website.");
  const { asset, bytes } = readPrivateAssetUpload(readJsonBody(request));
  await store.upload(asset, bytes);
  json(response, 201, { ok: true, data: asset });
}, "required");
