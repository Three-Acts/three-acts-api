# Shared platform HTTP contract

The shared application serves `/api/*` on its own origin. Use `@three-acts/sdk` for website calls. Source uses the SDK transport and the API-owned authoring types for staff and client management.

## Scopes and responses

- Pass `X-Workspace` with the immutable client workspace key on scoped routes. Pass `X-Site` with the website slug for additional sites. Requests with only `X-Workspace` select `main` in a workspace that has one. A legacy single-site deployment can omit both headers.
- Workspace and site identifiers select a request context. The API verifies bearer sessions, shopper ownership and editor permissions separately. Shopper sessions remain site-scoped. Agency routes derive access from the authenticated person's current memberships.
- Successful requests generally return `{"ok":true,"data":…}`. Failures return `{"ok":false,"error":{"code":"…","message":"…"}}` with an optional `details` field. Consumers should use the HTTP status and error code for branching.
- Scoped responses use `Cache-Control: no-store` in workspace mode. CORS varies on `Origin`, `X-Workspace` and `X-Site`. Set the explicit browser origins on the API if a consumer calls across origins.
- Use additive wire changes where possible. Keep established paths, status codes, context and field meanings compatible. A breaking change needs a new versioned contract, a window for both contracts, migration instructions and consumer verification.

## Site and published content

| Request | Contract |
| --- | --- |
| `GET /api/health` | Service liveness and timestamp. |
| `GET /api/site/features` | `{ features: ("auth" \| "commerce" \| "forms")[] }` for the resolved website. The API checks these flags on protected feature routes. |
| `GET /api/content/collections/:collectionId/records` | Reads published editorial snapshots as `{records,total}`. Supports `limit` (1–500), `offset`, `sortKey` and `sortDirection` (`asc` or `desc`). |
| `GET /api/content/project/collections/:collectionId/records` | Reads a configured project-wide published collection using the same query and response contract. The project and source site come from the API registry. |
| `GET /api/content/redirects` | Reads public redirects as `{redirects}`. |

A project can opt in to shared published content with `WORKSPACE_<WORKSPACE_KEY>__PROJECT_<PROJECT_KEY>_SHARED_CONTENT` such as `{"sourceSite":"store","collections":["articles"]}`. Use uppercase keys with underscores for hyphens. Both sites must be assigned to the same explicit project. The shared route returns `404 project_content_unavailable` when the requested collection is unavailable to that project. An invalid source configuration returns `503 project_content_unconfigured`. These snapshots are public under the source site's published content contract. Shopper sessions, orders and private access remain site-scoped.

Build ordinary editorial pages from these public snapshots. Make authenticated and operational requests at runtime. Source publishes updates to live snapshots before requesting a rebuild. A failed build leaves the previously shipped static deployment available.

## Website runtime

| Request | Contract |
| --- | --- |
| `POST /api/forms/submit` | Submits a contact, newsletter or inquiry form. The API validates and records accepted submissions for the selected site. |
| `POST /api/auth/sign-up` | Creates a site shopper and returns a signed session. |
| `POST /api/auth/sign-in` | Takes `{email,password,scope?}` and returns a session. The default scope is `shop`. Source requests `cms`. |
| `GET /api/auth/session` | Returns `{user}` for a valid bearer token or `{user:null}` when no session is active. |
| `POST /api/auth/sign-out` | The SDK drops its local token. Current bearer tokens expire according to the configured lifetime. |
| `GET, PUT /api/auth/account` | Reads or updates the signed-in shopper's profile. |
| `GET /api/shop/products` and `GET /api/shop/products/:slug` | Reads the live catalogue. |
| `GET, POST /api/shop/products/:slug/reviews` | Reads approved reviews and accepts new reviews for moderation. |
| `POST /api/shop/discounts/validate` | Checks a code for the current cart. A rejected code returns `{valid:false,reason}`. |
| `POST /api/shop/quote` | Takes `{lines,discountCode?,country,shippingMethod}` and returns `{breakdown,currency}`. Uses current product, inventory and discount rules and makes no operational writes. |
| `POST /api/shop/checkout` | Rechecks prices and stock, processes the payment result and creates the order. Returns `201` with `{order}`. Only the mock payment adapter is implemented. |
| `GET /api/shop/orders` and `GET /api/shop/orders/:orderNumber` | Requires a valid shopper bearer for the selected site and limits results to that shopper's orders. |

An explicitly disabled feature responds with `404 feature_disabled`. An invalid scope or token can also lead to `400`, `401`, `403` or `404` according to the route and authorization rule.

## Source management

The API-owned `packages/cms-schema/src/api-contract.ts` defines the CMS path builders, request types and route inventory. The app validates editor bearer sessions on scoped management routes. The configured legacy single-site publishing token is for server-side scripts.

- `GET /api/cms/workspaces` lists accessible workspaces. The agency routes under `/api/cms/agency` manage the directory, permissions, invitations and activity through an authenticated agency session.
- `POST /api/cms/agency/workspaces/:key/projects` accepts `{name,slug}` and `PATCH /api/cms/agency/workspaces/:key/projects/:projectKey` accepts `{name}`. An authorized workspace admin can use either route. The response is the updated workspace view.
- `POST /api/cms/agency/workspaces/:key/sites` accepts an optional `projectKey` for a new site. The workspace view includes project entries and each site's project key. Older sites keep an implicit project and their existing data identity.
- `/api/cms/collections/*` manages site records and uploads. Source uploads to an authorized, short-lived storage URL when the storage adapter supports direct upload.
- `POST /api/cms/publish` promotes queued edits. `POST /api/deploy` triggers the selected site's configured hook. `GET /api/deploy-status` returns its normalized status.

The enquiry API at the repository root has an independent contract and deployment. See the [root README](../../README.md) for its existing routes.
