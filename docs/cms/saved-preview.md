# Saved website preview

A site with its own renderer returns a preview inside Source. Every other site can [preview on its staging website](#preview-on-the-staging-website) with no extra server or key.

Source calls `POST /api/cms/preview` with its signed CMS session and the same `X-Workspace` and `X-Site` headers used to save changes. A publishing token cannot read drafts. The API reads the selected site's current working records and requests a separate Web build without modifying the public site or its publication queue.

## Configure one renderer per site

Use the site's regular environment prefix. For example, workspace `example-client` and site `launch` use these settings.

```dotenv
WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_DRAFT_PREVIEW_ORIGIN=https://preview.example.com
WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_DRAFT_PREVIEW_SECRET=
```

Supply the same private random secret on the API and the matching Web renderer. Use at least 32 printable non-space ASCII characters and keep it separate from editor, API and deployment credentials. Set an exact HTTPS origin with no path or trailing slash. Local development also accepts an HTTP loopback server. The API sends the snapshot to `/render` with the secret as a bearer token and refuses redirects. The renderer must verify the token, workspace and site before processing any snapshot.

## Requests and results

An empty JSON object selects the website's default view. A saved record can be selected with `{"target":{"collectionId":"articles","recordId":"article-intro"}}`. To navigate, send a site-relative path such as `{"path":"/blog/intro"}`. Paths exclude queries, fragments and encoded separators. The browser cannot choose the renderer, credentials or snapshot content.

Working values come from the site's enabled editorial collections, including operator-defined collections and the catalogue on commerce sites. The payload excludes live snapshots, analytics settings, operational records, media library rows and redirects. An unpublished record marked `not_published` appears only when explicitly selected. A missing record or target outside the eligible collections returns `404 preview_page_missing` unless the request also specifies a path. In that case the renderer receives only the path selection. Default ordering matches published content, newest creation time first with IDs in ascending order for ties.

The standard API success envelope contains `html`, `path`, `paths`, `assetOrigin` and an optional HTTPS `mediaOrigin`. Render previews in a sandboxed frame. Treat the HTML as private editorial input. Never inject it into the editor document, include it in logs or store it in a shared cache.

For interactive previews a trusted renderer can return an optional `runtime` in the same private response. It contains the site's compiled `modules` keyed by `/_astro/` JavaScript path (canonical base64, 160 files and 1.5 MiB encoded in total) and `scripts` for the Astro client runtime (up to eight, each at most 32,768 characters). The API rejects malformed bundles and drops other runtime fields. This is executable website code. Use only a trusted per-site renderer. Source runs it in an opaque iframe with network requests, form submissions and top-level navigation disabled. Never execute scripts supplied inside the HTML. Renderers without a bundle retain internal navigation and native controls.

Renderers may include `pageRecords`, linking generated paths to saved records using `path`, `collectionId` and `recordId`. The API checks each unique link against the same scoped snapshot. Source receives `pages` entries containing `path`, `label`, `kind` (`page` or `cms`) and `publishStatus`. CMS items also include `collectionId` and `collectionLabel` from the authorized collection registry so Source can group results. The label uses the collection's title field, which is `pageName` for page settings. System routes without a record remain selectable through `paths`.

CMS entries also carry `collectionId` and `collectionLabel` from the scoped registry. Source uses the ID to keep collections separate and the label for group headings. Older responses without these fields still appear under CMS items.

A site can have one render in progress per API process. Hosted limits also apply across instances. A busy renderer returns `429 preview_busy`. Missing or rejected credentials return `503 preview_unconfigured`. Renderer errors return `502 preview_failed` without the upstream response body.

The editor sends up to 4 KiB of selection data. The API reads the snapshot in pages of 100, then sends it to the dedicated renderer without a fixed record or input byte quota. Update Web’s renderer first. An operator can set `DRAFT_PREVIEW_MAX_BYTES` on the renderer to fit the host. Exceeding its input limit returns `413 preview_failed`. The renderer and API still hold the snapshot in memory. The API allows 30 seconds in total, returns `504 timeout` on expiry, gives the renderer up to 25 seconds and accepts up to 3.5 MiB of JSON, 2 MiB of HTML and 4,096 page paths.

## Preview on the staging website

Without a renderer, `POST /api/cms/preview` returns `503 preview_unconfigured`. Use the site's existing [staging destination](client-workspaces.md#publishing-destinations) instead. It takes two requests, both used by an ordinary staging publish.

1. `POST /api/cms/publish` with `{"target":"staging","preview":true,"version":"<staging version>","reviewed":[{"collectionId":"articles","id":"<id>","modifiedAt":"<saved time>"}]}`. It returns `{published, revision, preview: true}`, where `published` counts the working copies included.
2. `POST /api/deploy` with `{"target":"staging","revision":"<revision>","version":"<staging version>"}`, then poll `GET /api/deploy-status` as usual.

The preview holds the live content, everything already queued and the one item in `reviewed`. The item can be a draft, queued or not published. An unchanged published item adds nothing because its live version is already there, and an empty `reviewed` previews live content and the queue. Other drafts are never included. The server reads the queue itself, so the client doesn't send it.

The preview replaces what is on staging, and anyone who has the staging address can open it. It doesn't change the queue, any item's status or the live site. The staging snapshot carries `preview: true` until the next ordinary staging publish, and the website keeps those builds out of search results whatever the site settings say.

| Response | Reason |
| --- | --- |
| 400 `validation` | The item or a queued item is incomplete. The message and `details.records` name the fields. Also returned for more than one item, a collection without a publishing workflow, or a target other than staging. |
| 409 `destination_unavailable` | Staging isn't ready. The message gives the setup state. |
| 409 `conflict` | The item, queue, live content or staging setup changed, or queued items are scheduled for staging. |
| 503 `unavailable` | The staging build credential or database migration is missing. |
