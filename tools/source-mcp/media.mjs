import { z } from "zod";
import { cms, confirm, id, modified, site, SourceError } from "./client.mjs";
import { save, update } from "./content.mjs";

const file = {
  ...site, fileName: z.string().min(1).max(255).regex(/^[^/\\]+$/), contentType: z.string().min(1).max(127),
  data: z.base64().min(4).max(139810136).describe("Raw base64, without a data URL prefix. Up to 100 MiB with direct storage.")
};

export async function upload(request, a) {
  const path = cms + "/collections/media-library/assets/file";
  const bytes = Buffer.from(a.data, "base64");
  const metadata = { fileName: a.fileName, contentType: a.contentType, size: bytes.length };
  const prepared = await request(a, path, "POST", { mode: "prepare", ...metadata });
  if (prepared.mode === "bridge") return request(a, path, "POST", { ...metadata, data: a.data });
  const url = new URL(prepared.uploadUrl);
  if (prepared.mode !== "direct" || url.protocol !== "https:" || url.username || url.password || url.port ||
    !url.hostname.endsWith(".r2.cloudflarestorage.com")) {
    throw new SourceError("upload_destination", "Unexpected signed upload destination.");
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(prepared.headers)) {
    if (["content-type", "content-disposition", "cache-control", "if-none-match"].includes(key.toLowerCase())) headers.set(key, value);
  }
  const sent = await fetch(url, { method: "PUT", headers, body: bytes, redirect: "error", signal: AbortSignal.timeout(120000) });
  if (!sent.ok) throw new SourceError("upload_failed", "Storage rejected the upload.", sent.status);
  return prepared.asset;
}

async function fileValues(request, a) {
  const asset = await upload(request, a);
  if (!asset?.url) throw new SourceError("upload_failed", "Missing uploaded file URL.");
  return { file: asset.url, fileSize: asset.size, fileType: a.contentType, uploadedAt: new Date().toISOString() };
}

export function media({ create, change, request }) {
  create("upload_asset", "Upload a public media file and register it in the library. Never upload secrets.",
    { ...file, assetName: z.string().min(1), altText: z.string().optional(), ...confirm },
    async a => save(request, a, "media-library", { assetName: a.assetName, altText: a.altText, ...await fileValues(request, a) }));
  change("replace_asset", "Upload a replacement while retaining previous file history.",
    { ...file, recordId: id, expectedModifiedAt: modified, ...confirm },
    async a => update(request, a, "media-library", await fileValues(request, a)));
}
