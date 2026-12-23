# Media storage and delivery

The Media Library uploads images, video and documents for use in published content. Those objects use the site's public storage prefix and the CDN configured by `R2_PUBLIC_ORIGIN`. The Sensitive checkbox obscures an asset in Source previews.

On shared sites, replacing a file keeps every published link to it working. The replacement joins the publish queue, and the next publish points the old address at the new file. This covers images, videos and documents such as PDF and CSV. A replacement must be the same kind: an image for an image, a video for a video, a document for a document. `POST /api/site/media` takes up to 100 `paths` from the website build and returns the approved replacements as `files`, keyed by the old path, with the content `revision`.

**Private files** in Source's Assets area use a dedicated bucket and the authenticated editor's current site. Editors can upload, download and remove files. These files have no published record, do not enter the Media Library or a collection picker, and cannot be selected for public delivery by their ID.

## Configure a site

1. Create a dedicated private R2 bucket. Leave both public development URLs and custom domains disabled. Verify that requesting a known object without authentication fails before uploading real files. Grant a separate R2 access key Object Read & Write access only to this bucket. [R2 public bucket settings](https://developers.cloudflare.com/r2/buckets/public-buckets/) · [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/)
2. Set `R2_PRIVATE_BUCKET`, `R2_PRIVATE_ACCESS_KEY_ID` and `R2_PRIVATE_SECRET_ACCESS_KEY` in the API environment. Set `R2_PRIVATE_ACCOUNT_ID` when the account differs from `R2_ACCOUNT_ID`.
3. Enable the site with `R2_PRIVATE_MEDIA=1` under its existing environment prefix. A named workspace's main site uses `WORKSPACE_<WORKSPACE>_R2_PRIVATE_MEDIA`. An additional site uses `WORKSPACE_<WORKSPACE>__SITE_<SITE>_R2_PRIVATE_MEDIA`.
4. Configure closed CMS sign-in and an explicit `AUTH_SECRET` of at least 32 characters. In env-based auth the API checks the current `CMS_EDITORS` allowlist as well as workspace membership. With the agency store it checks the person's current role and workspace access. Never reassign a populated site namespace to an unrelated client.
5. Verify upload, download and deletion in Source with a disposable file. Test a signed download after the 60-second expiry and confirm an editor from another workspace cannot request a link. The API uses the R2 S3 API endpoint for the signed GET. No private-bucket CORS rule is required for Source's server-mediated uploads and navigation downloads. [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)

The API accepts up to 3 MiB per private file so encoded uploads fit within Vercel's request limit. It stores files as non-cacheable attachments. A signed download grants access to anyone holding the link until expiry or file deletion. Show a fresh download link only when the current editor requests a file. [Vercel request and response size limits](https://vercel.com/kb/guide/how-to-bypass-vercel-body-size-limit-serverless-functions)

For local development, `PRIVATE_MEDIA_LOCAL=1` enables a file store under `<CMS_DATA_DIR>/private-media/<workspace>/<site>`. Source uses the same editor routes. The local store never runs on hosted deployments and the existing `/api/uploads` route only reads under `<CMS_DATA_DIR>/uploads`.

## API

- `GET /api/cms/media/private?availability=1` reports availability for the selected site without contacting R2.
- `GET /api/cms/media/private` lists up to 50 private files, with an optional `cursor` for the next page.
- `POST /api/cms/media/private` accepts the file name, byte size and base64 data, then returns the stored metadata.
- `GET /api/cms/media/private/:fileId` returns a short-lived signed attachment URL or local download bytes.
- `DELETE /api/cms/media/private/:fileId` removes the object in the selected site only. Retrying an already completed deletion is safe.

The path builders and DTOs are in `src/contracts/cms/private-media.ts`. Sending an unauthenticated request, publishing bearer or shopper token does not authorize these operations. Customer downloads and purchase entitlements require a dedicated delivery policy.
