/** Separate from published Media Library assets. Source requires an editor session. */
export const PRIVATE_MEDIA_MAX_BYTES = 3 * 1024 * 1024;

export type PrivateAsset = {
  id: string;
  name: string;
  size: number;
  uploadedAt: string;
};

export type PrivateAssetPage =
  | { available: false }
  | { available: true; assets: PrivateAsset[]; nextCursor?: string; downloadAccess?: "administrators" | "editors" };

export type PrivateAssetUpload = { name: string; size: number; data: string };

export type PrivateAssetDownload =
  | { mode: "link"; name: string; url: string }
  | { mode: "inline"; name: string; data: string };

export const privateMediaPaths = {
  availability: () => "/cms/media/private?availability=1" as const,
  list: (cursor?: string) =>
    (cursor ? `/cms/media/private?cursor=${encodeURIComponent(cursor)}` : "/cms/media/private") as `/${string}`,
  asset: (id: string) => `/cms/media/private/${encodeURIComponent(id)}` as const
};
