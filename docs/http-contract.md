# Shared platform HTTP contract

One deployment serves platform and legacy enquiries under `/api/*`. Use `@three-acts/sdk` for website calls. Source uses the SDK transport and the API-owned authoring types for staff and client management.

## Scopes and responses

- Pass `X-Workspace` with the immutable client workspace key on scoped routes. Pass `X-Site` with the website slug for additional sites. Requests with only `X-Workspace` select `main` in a workspace that has one. A legacy single-site deployment can omit both headers.
- Workspace and site identifiers select a request context. The API verifies bearer sessions, shopper ownership and editor permissions separately. Shopper sessions are scoped to the issuing site or its explicitly configured project shop. Agency routes derive access from the authenticated person's current memberships.
- Successful requests generally return `{"ok":true,"data":…}`. Failures return `{"ok":false,"error":{"code":"…","message":"…"}}` with an optional `details` field. Consumers should use the HTTP status and error code for branching.
- Scoped responses use `Cache-Control: no-store` in workspace mode. CORS varies on `Origin`, `X-Workspace` and `X-Site`. Set the explicit browser origins on the API if a consumer calls across origins.
- Use additive wire changes where possible. Keep established paths, status codes, context and field meanings compatible. A breaking change needs a new versioned contract, a window for both contracts, migration instructions and consumer verification.

## Site and published content

| Request | Contract |
| --- | --- |
| `GET /api/platform-health` | Service liveness and timestamp on all origins. `/api/health` preserves the liveness format for the requested hostname. |
| `GET /api/site/features` | `{ features, managesShopAccounts?, managesAnalytics? }` for the resolved website. A linked order portal reports `managesShopAccounts: false`. A site with analytics explicitly disabled reports `managesAnalytics: false`. The API enforces capabilities on the applicable routes. |
| `GET /api/content/collections/:collectionId/records` | Reads published editorial snapshots as `{records,total}`. Supports `limit` (1–500), `offset`, `sortKey` and `sortDirection` (`asc` or `desc`). |
| `GET /api/content/project/collections/:collectionId/records` | Reads a configured project-wide published collection using the same query and response contract. The project and source site come from the API registry. |
| `GET /api/content/redirects` | Reads independent and linked rules as `{redirects}`. Linked rules follow the live destination and exclude pending targets, withdrawn pages and sources that are in use again. |

For an article rename, include its current live slug in the `previousSlugs` JSON array stored as text on that article. The API preserves earlier aliases, drops the new slug from the list and rejects unrelated paths. Omit the current live slug to decline the new redirect. The SDK exposes the published array on `Article.previousSlugs`. Web compiles these addresses with the article in the same revision and verifies both generated files before writing the release marker. Install `20261212105857_article_redirects.sql` on each site before enabling the updated API.

A project can opt in to shared published content with `WORKSPACE_<WORKSPACE_KEY>__PROJECT_<PROJECT_KEY>_SHARED_CONTENT` such as `{"sourceSite":"store","collections":["articles"]}`. Use uppercase keys with underscores for hyphens. Both sites must be assigned to the same explicit project. The shared route returns `404 project_content_unavailable` when the requested collection is unavailable to that project. An invalid source configuration returns `503 project_content_unconfigured`. These snapshots are public under the source site's published content contract. Sharing published content grants no shopper or private-data access. Project commerce has a separate opt-in and authorization policy.

Build ordinary editorial pages from these public snapshots. Make authenticated and operational requests at runtime. Source publishes updates to live snapshots before requesting a rebuild. A failed build leaves the previously shipped static deployment available.

### Static page settings

An authorised editor can request `GET /api/cms/collections/page-settings/records?pageRoutes=1&limit=1`. Alongside the usual records, `pageRoutes` returns the live build's UTC timestamp, canonical origin, site title template and public defaults as `{builtAt,canonicalOrigin,titleTemplate,routes:[{path,title,description}]}`. Discovery reads only `/three-acts-pages.json` on the site's configured `PUBLISH_VERIFY_ORIGIN`. The built canonical origin must match `PUBLISH_CANONICAL_ORIGIN` when configured, otherwise the verified serving origin. Discovery returns null if unconfigured and 503 for an unreachable, invalid, oversized (over 256 KiB) or wrong-site manifest. Ordinary record reads remain independent.

Creating page settings verifies the exact path again against that deployment. Updates cannot change the path. CSV import uses `match: "pagePath"` to update existing settings only. To hand off a new path, deploy the website route first and then initialise its settings in Source.


### Website capability settings

The supported capability keys are `auth`, `commerce`, `forms`, `order-history`, and `analytics`. Order history requires auth. Signed-in storefronts with commerce also select order history because checkout uses the protected order detail. A project portal can use `auth,order-history` with commerce disabled.

`GET /api/cms/agency/workspaces/:key/sites/:siteSlug/features` gives an authorized workspace user `{ features, override, available, defaults, inUse }`, where `available` lists the features this website can turn on and `defaults` the ones it gets when `override` is `null`. `defaults` is left out when the server's configuration can't be read. For people who can manage the site, `inUse` counts what the switched-on features hold: `{ forms?, commerce?, auth?, analytics? }` for forms with a definition or messages, products, customers, and 1 when an analytics provider is set. Zero is left out, and so is a count that failed. The same path accepts `PATCH { features }` from users who can manage sites in the workspace, and returns `{ features, override, defaults }`. An explicit array replaces the site override. An empty array turns off optional features, and `null` restores the site-prefixed `PLATFORM_FEATURES` environment setting or the legacy default. The legacy set is `auth,commerce,forms,order-history`. The API rejects unsupported values and enforces the saved settings on the related routes. It counts again before it saves. Switching off a feature that is in use, also through `null`, returns `409 capability_in_use` with the counts in `details.inUse`. When a count fails it returns `503 capability_use_unavailable`. Neither changes the features. On a shared installation the first `auth`, `commerce` or `order-history` also creates the site's [shop](cms/shared-source.md#shops-and-customer-accounts). It returns `503 shops_not_installed` when the shared database lacks the shop migrations and `503 shop_install_failed` when the installation failed. Neither changes the features.

The next three routes need permission to manage sites in the workspace.

| Request | Contract |
| --- | --- |
| `GET /api/cms/agency/workspaces/:key/sites/:siteSlug/forms` | Returns `{ version, definitions, recipients: { default, forms }, seen: [{ id, count, lastAt }] }`. Definitions from `PLATFORM_FORMS` appear until stored ones replace them. `FORM_INBOX` addresses are never returned. `environmentInbox: true` says they are in use because no recipients are stored. `seen` lists every form name with stored submissions. |
| `PATCH /api/cms/agency/workspaces/:key/sites/:siteSlug/forms` | Takes `{ expectedVersion, definitions?, recipients? }` and returns the same shape. A part left out is unchanged. An outdated version returns `409 forms_changed`. Leaving out a definition deletes that form, which returns `409 form_in_use` while the form has messages. |
| `GET /api/cms/agency/workspaces/:key/sites/:siteSlug/usage` | Returns `{ records, bytes, submissions }`: content items, their size, and form messages. |

The public feature response is served without CDN caching. Hosted API instances may retain their agency snapshot for up to five seconds. Rebuild the static website after changes to publish matching routes and components.

## Website runtime

| Request | Contract |
| --- | --- |
| `GET /api/forms/definitions?form=:id` | Reads the approved public field definition for a custom form on the selected website. |
| `POST /api/forms/submit` | Validates and saves a contact, newsletter, inquiry, or site-configured form. The receipt confirms storage only. Legacy built-in inputs remain supported. Shared sites also accept [custom forms with no definition](cms/shared-source.md#forms). |
| `GET /api/cms/collections/form-submissions/records` | Inbox readers receive private submissions. Pass `purpose=export` for downloads. Only submission managers can export, import or delete. |
| `POST /api/cms/collections/form-submissions/records/:recordId` | An inbox reader can send `{"action":"mark-read"}` to acknowledge a shared unread item. Returns the submission. |
| `GET /api/forms/brief/:recordId` | Downloads a [private enquiry PDF](cms/inquiry-briefs.md) for an authorised inbox reader with a signed editor session. |
| `POST /api/auth/sign-up` | Creates a site shopper and returns a signed session. |
| `POST /api/auth/sign-in` | Takes `{email,password,scope?}` and returns a session. The default scope is `shop`. Source requests `cms`. |
| `GET /api/auth/session` | Returns `{user}` for a valid bearer token or `{user:null}` when no session is active. |
| `POST /api/auth/sign-out` | The SDK drops its local token. Current bearer tokens expire according to the configured lifetime. |
| `GET, PUT /api/auth/account` | Reads or updates the signed-in shopper's profile. |
| `POST /api/auth/password-reset` | Takes `{token,password}` from a site-specific shopper reset or invitation link. Shoppers ask support via `/contact` and an authorised People operator requests delivery. |
| `POST /api/auth/editor-recovery` | Takes `{email}`. With agency mail configured, acknowledges every address with `{requested:true}`. Only existing editor password holders receive a link at their stored address. |
| `POST /api/auth/editor-password` | Takes `{token,password}` from the single-use editor link. Returns `{updated:true,editorId}`, replaces the password and invalidates earlier editor sessions. Membership and invitations remain unchanged. |
| `GET /api/shop/products` and `GET /api/shop/products/:slug` | Reads the live catalogue. |
| `GET, POST /api/shop/products/:slug/reviews` | Reads approved reviews and accepts new reviews for moderation. |
| `POST /api/shop/discounts/validate` | Checks a code for the current cart. A rejected code returns `{valid:false,reason}`. |
| `POST /api/shop/quote` | Takes `{lines,discountCode?,country,shippingMethod}` and returns `{breakdown,currency,payment?}`. Uses current stock, prices and discounts. Hosted sites see their available payment method. |
| `POST /api/shop/checkout` | Returns `201` with `{order}` in mock mode. Hosted mode requires `Idempotency-Key` and returns `{payment}` with an attempt ID and, when available, a redirect to the provider. |
| `GET /api/shop/checkout/status?attempt=:id` | Reads the status of a hosted attempt. It checks the signed-in shopper or the guest key attached to the attempt. |
| `POST /api/finance/payments/notice` | A website asks the API to look at one payment. Signed over the exact bytes. 200 means the result is stored and 202 that the named refund isn't final yet. Any other answer means the provider should send its message again. |
| `GET, POST /api/finance/recovery` | `GET` lists the payments that need attention, with the customer and the order. Workspace administrators only. `POST` checks this site's open payments now, for the same people or the site's `FINANCE_RECONCILE_TOKEN`. See [payment recovery](payment-recovery.md). |
| `POST /api/finance/resolve` | Takes `{attemptId, action}`. `close_unpaid` ends an open payment and `late_payment_handled` takes a late payment off the list. Workspace administrators only. |
| `POST /api/finance/reconcile` | Takes `{attemptId, providerReference?}` and settles that payment from what the website reports. Same access as `POST /api/finance/recovery`. |
| `GET /api/cron/payments` | Checks the open payments of every shop. Needs `Authorization: Bearer <CRON_SECRET>` and takes no site headers. [Has to be scheduled](payment-recovery.md#schedule-the-check). |
| `GET /api/shop/orders` and `GET /api/shop/orders/:orderNumber` | Requires a valid shopper bearer for the selected site and limits results to that shopper's orders. |

An explicitly disabled feature responds with `404 feature_disabled`. An invalid scope or token can also lead to `400`, `401`, `403` or `404` according to the route and authorization rule.

## Source management

The API-owned `src/domains/cms-schema/api-contract.ts` defines the CMS path builders, request types and route inventory. The app validates editor bearer sessions on scoped management routes. The configured legacy single-site publishing token is for server-side scripts.

- `GET /api/cms/workspaces` lists accessible workspaces. The agency routes under `/api/cms/agency` manage the directory, permissions, invitations and activity through an authenticated agency session.
- `POST /api/cms/collections/:collectionId/records/:recordId/redirect` accepts `{liveSlug, slug}` matching the published and saved values. It derives the route and creates one linked 301 in `redirect-rules`. Repeat requests for the same rule are safe. To change a pending target, include the existing rule’s `modifiedAt` as `replaceModifiedAt`. Manual rules are never replaced. Staging and production resolve these links independently against the records in each build.
- `POST /api/cms/agency/workspaces/:key/projects` accepts `{name,slug}` and `PATCH /api/cms/agency/workspaces/:key/projects/:projectKey` accepts `{name}`. An authorized workspace admin can use either route. The response is the updated workspace view.
- `DELETE /api/cms/agency/workspaces/:key/projects/:projectKey` deletes a registered project and returns the updated workspace. The caller must have permission to manage sites. Its sites keep all data and revert to their own implicit keys. If a shared binding or key conflict prevents any move, the entire operation fails with 409. A missing or implicit project returns 404.
- `POST /api/cms/agency/workspaces/:key/sites` accepts an optional `projectKey` for a new site. The workspace view includes project entries and each site's project key. Older sites keep an implicit project and their existing data identity.
- `PATCH /api/cms/agency/workspaces/:key/sites/:siteSlug/project` accepts `{projectKey}` from a site manager. Pass a registered project key from the same workspace or explicit `null` for a standalone site. Returns the updated workspace view. Moving keeps the site slug and data. A shared shop binding, a shared content source or a collision with the standalone key produces a 409 response.
- `PATCH /api/cms/agency/workspaces/:key/sites/:siteSlug` accepts `{name?, siteUrl?}` from a site manager. The slug never changes. Changing `siteUrl` on a site with managed hosting returns `422 address_managed`.
- `DELETE /api/cms/agency/workspaces/:key/sites/:siteSlug` archives a site and `POST .../sites/:siteSlug/restore` brings it back with its content, settings, access and hosting. Both need a site manager and return the workspace view. For site managers that view includes `archivedSites: {slug, name, archivedAt, siteUrl?, archivedBy?}[]`, where `archivedBy` is a person's name. A shop can be archived while it sells, and its open payments still settle afterwards. Archiving returns 409 `payments_unsettled` only while a person has to act on a payment, and 409 while a shared content or shop binding remains. Deleting a workspace also returns 409 while a shop still sells (`shop_active`), closed less than a minute ago (`shop_closing`) or has any payment left to settle (`payments_unsettled`), archived sites included. The message says what to do, and `details.unsettled` counts the payments. Every request for an archived site answers 404, except `POST /api/finance/payments/notice`. Restoring returns 404 for a site that isn't archived and 409 if a project now uses its key.
- `POST /api/cms/agency/workspaces/:key/sites/:siteSlug/duplicate` accepts `{name, slug}` from an agency administrator, plus `{visibility, confirm: true}` when managed hosting is on, as for a new site. It copies collections, features, forms, saved prices and email sender, and the project, never content or media. A copy takes no payments until its own website has a provider. On a shared installation the copy gets its own empty shop. If the shop can't be installed, the copy is still created with `auth`, `commerce` and `order-history` off.
- A member's `access.sites` can include the slug of an archived site. `PATCH .../members/:personId/access` replaces the whole selection: send that slug to keep the grant or leave it out to drop it. Granting an archived site to someone who doesn't hold it returns 422.
- For agency administrators, a site's `hosting` can include `problem: {provider, message}` with `provider` set to `github`, `vercel` or `cloudflare`. `POST .../sites/:siteSlug/provision` with `{confirm: true}` retries a `failed` or `reconcile` setup. It returns 200 with the resulting state even when setup stops again. A failed availability check returns `503 hosting_unavailable` with `details.provider`.
- `/api/cms/collections/*` manages site records and uploads. Source uploads to an authorized, short-lived storage URL when the storage adapter supports direct upload.
- `GET /api/cms/collections/:collectionId/records/:recordId/history?offset=0` returns `{versions, hasMore}`, newest first. Advance by the returned count. `POST` to the same URL with `{versionId, expectedModifiedAt}` to restore editable values. It returns `{record}` or HTTP 409 after a concurrent change. See [record history](cms/record-history.md) for storage, permissions and restore behavior.
- `GET /api/cms/history?limit=25&offset=0` lists the published versions of a shared site for its administrators, newest first: `{revision, publishedAt, actor, event, restoredFrom, itemCount}`. Add `revision`, `collectionId` and `recordId` to read what is in one.
- `POST /api/cms/history` with `{revision, confirm: true, expectedRevision}` restores the whole website to that version and returns `{revision, publishedAt}` of the new one. `expectedRevision` is the newest version that isn't a staging one, or null when there is none. It returns 409 `conflict` when that moved. Call `POST /api/deploy` afterwards. With `collectionId`, `recordId` and `expectedModifiedAt` instead, it restores one item as a draft. See [published versions](cms/shared-source.md#restore-a-whole-website).
- `POST /api/cms/media/uses` takes `{ids}` with up to 100 library asset IDs. The scoped response contains `{uses, complete}`. Deletion and file replacement recheck references on the server.
- `GET /api/cms/schedules` lists pending jobs and recent outcomes. Pass `?id=<uuid>` to inspect the reviewed items. `POST` accepts `{target, version, reviewed, scheduledAt}` with a UTC ISO instant or `{cancel: id}` to cancel a pending job. [Worker setup and execution](cms/scheduled-publishing.md) covers the separately authenticated `GET /api/cron/publish` endpoint.
- `GET, POST /api/cms/media/private` lists or uploads private files for authorized editors. `GET, DELETE /api/cms/media/private/:fileId` creates a scoped short-lived download URL or deletes the file.
- `GET /api/cms/publishing` returns `destinations` for independently configured builds. Each of `staging` and `production` is an available address or null. Treat a missing field as unavailable. Each connected entry in `environments` includes the linked repository, branch, managed and custom domains, and an opaque configuration `version`. Pass that version back for publish and deploy to detect changes.
- Site administrators can list branches with `GET /api/cms/publishing/:target/branches` or submit `{branch, version}` with POST. The API checks membership in the linked repository and reads back Vercel’s tracked branch.
- Administrators add a domain via `POST /api/cms/publishing/:target/domains` with `{name}`. Use POST on `.../domains/:name/verify` or `.../domains/:name/primary` and DELETE on `.../domains/:name`. Writes return the refreshed publishing settings. Legacy unscoped domain actions apply to production.
- `POST /api/cms/publish` takes `{target, reviewed, version}`. Each reviewed item has `collectionId`, `id` and `modifiedAt`. By default the server verifies the full queue and returns `{published, revision}`. Pass `scope: "selected"` with an explicit destination, setup version and one or more reviewed drafts or queued items to publish only those versions. A staging publish creates a separate snapshot and retains the queue. A production publish promotes the reviewed changes to live values. See [selected publication](cms/verified-publishing.md#publish-individual-items).
- For a preview on the staging website, send `{target: "staging", preview: true, version, reviewed}` to `POST /api/cms/publish`, with no more than one item in `reviewed`. The response is `{published, revision, preview: true}`. Then call `POST /api/deploy` with the staging target and that revision. See [preview without a renderer](cms/saved-preview.md#preview-on-the-staging-website).
- `POST /api/deploy` takes `{target, revision, version}`. For a rebuild only, omit the revision. Poll `GET /api/deploy-status` with the same target and the revision returned by the deploy call, using the returned `deploymentId` as `id`. For legacy hooks start with `after` and `since`, then poll by `id`. A READY response for staging verifies the served snapshot and never collects production files.
- Each request selects one target, `staging` or `production`. Source completes staging before starting production when both are selected. A stale review blocks production. Legacy calls without targets remain supported on sites with no staging configuration.
- `GET /api/site/staging` is a server-only, uncached build read. Send `X-Workspace`, `X-Site` and the site's `X-Staging-Secret`. The result contains `site`, `revision`, `collections` and `redirects`. It adds `media` when files were replaced, `preview: true` for a [preview build](cms/saved-preview.md#preview-on-the-staging-website), and `productionUrl`, the live site's origin for canonical links, once the site has one. The first successful staging publish creates the snapshot. See [destination setup](cms/client-workspaces.md#publishing-destinations).

See also [Finance](finance.md) and [project commerce](project-commerce.md).

The enquiry route preserves its existing [compatibility contract](enquiries.md) on the shared API.
