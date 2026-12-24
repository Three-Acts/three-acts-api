# One Supabase project for agency websites

Use this mode for agency-managed websites. A new site starts empty and can also use forms, analytics, and its own [shop and customer accounts](#shops-and-customer-accounts). Keep sites that need scheduled publishing on the dedicated backend. This switch applies to an entire API deployment. Do not enable it on a mixed deployment. R2 storage, private file access, website builds and domain configuration remain separate.

## Install once

1. In a fresh Supabase project install `schema/agency/agency-documents.sql` and `schema/migrations/20261212091000_request_limits.sql`. Grant the API role `select, insert, update` on `public.agency_documents`. Existing agency stores keep their directory and version.
2. Let the [automatic database updates](database-updates.md) install `schema/shared`. They run on every merge to `main`, and add only the files a database doesn't have yet. Until they have run, form requests return `503 forms_not_installed`, turning on a shop returns `503 shops_not_installed`, and nobody can change collections (`503 schema_guard_required`) or restore a whole website. Everything else keeps working. Do not install dedicated website migrations here.
3. Back up the current directory and every existing website. Freeze changes before copying. This migration provisions empty sites. It does **not** import records from separate site databases. For populated sites, convert working and live values, preserve IDs, references, media paths and publication state, and reconcile counts and revisions before switching. Keep the old deployment available until verification.
4. Set `SOURCE_SHARED_CMS=1`, `AGENCY_SUPABASE_URL` and `AGENCY_SUPABASE_SERVICE_ROLE_KEY` on the API. Use a server-only Supabase secret. Keep the usual authentication, owner, origins and R2 settings. A first-ever owner still needs the [agency bootstrap](client-workspaces.md). Never put these secrets in Vite or client code.
5. Sign in, create a site in Source, open it and test a private draft. Check `GET /api/site/readiness` with the site's immutable `X-Workspace` and `X-Site` values. Verify public reads separately. For rollback after writes, reconcile changes before restoring a previous deployment. Switching the flag alone does not copy data back.

For optional website accounts, private resources, live values and event delivery, follow [Running a website with Source](../client-workflows.md). Apply all migrations through 014 before rolling out the API. Shared hosted checkout depends on 011 even when membership is unused.

## Access model

Agency owners and administrators can open every site. Workspace administrators can manage the workspace. Existing editor memberships grant the entire workspace unless explicitly restricted. For clients limited to particular websites, select projects or sites in the invitation dialog in updated Source clients or send the restriction **with the invitation** using the API. An unrestricted invitation grants the entire workspace on acceptance.

- `POST /api/cms/agency/workspaces/{key}/invitations` accepts an editor's email, role and optional `access` object. Use `POST /api/cms/agency/workspaces/{key}/invitations/scoped` for restricted editors. It requires a scope and fails on older deployments. Workspace administrators can detect support through `capabilities.editorAccess`.
- `PATCH /api/cms/agency/workspaces/{key}/members/{personId}/access` replaces an editor's selection. Supply `{"access":{"projects":["campaign"],"sites":["news"]}}` to grant all current and future sites in that registered project plus one site. Two empty arrays grant no sites. Explicit `null` restores workspace access. Administrative roles always have their full scope.
- Browser sessions never get privileged database credentials. Source verifies the signed session and filters its directory and activity. The server-only database function checks the current identity, session generation, membership and grants again. Browser database roles have no table or RPC access. The public projection includes published field values and redirect rules only.

The directory document is the atomic write interface for existing agency commands. A trigger maintains structured people, workspace, project, website, role and grant tables in the same transaction. Never edit the projection directly. Archiving a site deactivates its records and restoring it makes the same records available again. Changing a workspace address preserves its key. Public media URLs remain public, including files linked to drafts.

## Manage a schema through MCP

See [Three Acts Source](../../tools/source-mcp/README.md) for the hosted connection and tool directory.

Every shared website starts with an empty CMS. Site creation writes the directory entry and one published site settings record with the site's name, production indexing on and staging indexing off. If the settings cannot be written, the site is still created and Source adds the record the first time someone saves settings. There are no starter collections, sample records or presets. Pages, media, redirects and site settings use independent system definitions. The CMS shows exactly the custom collections defined for the site, including collections with zero records. References must point to another definition in the same schema or to the collection itself. The editor and published content endpoints return HTTP 404 for undeclared collections.

Run `npm ci --ignore-scripts --prefix tools/source-mcp`. Register `node /absolute/path/to/tools/source-mcp/server.mjs` as a stdio server. Supply a signed-in Source session through a secret environment variable named `SOURCE_SESSION_TOKEN`. [Sign in](../../tools/source-mcp/README.md#sign-in) shows how to get one; it lasts 14 days. The default API origin is `https://api.threeacts.dev`. Set `SOURCE_API_ORIGIN` only for a trusted deployment. Renew expired sessions and never commit them.

1. Use `create_site` with `workspace`, `site`, `name` and optionally `projectKey`, or use New site in Source.
2. Call `read_site_schema`. Pass the returned version and complete collection list with edits to `update_site_schema`, with explicit confirmation. For a site with no custom collections, a first call might look like this.

```json
{
  "workspace": "studio",
  "site": "journal",
  "expectedVersion": 0,
  "confirm": true,
  "collections": [
    {
      "id": "custom-events",
      "label": "Events",
      "fields": [{"key": "startsAt", "label": "Starts at", "type": "datetime"}]
    }
  ]
}
```

3. Choose **Refresh collections** in the empty CMS or reload the editor. Title and slug are automatic for custom collections. Add optional fields and change labels in place. Use `delete_field` or `delete_collection` with the latest version and explicit confirmation. The API rejects referenced or populated collections and fields with draft or live data, including false and zero. Collection and field counts have no fixed product quota. Send the complete schema within the API request size limit. The equivalent HTTP path is `GET` or `PATCH /api/cms/agency/workspaces/{key}/sites/{slug}/schema`.
   | Field `type` | Stored value |
   | --- | --- |
   | `text`, `textarea`, `number`, `boolean`, `datetime` | The value itself. A textarea can set `"format": "rich-text"`. |
   | `image`, `video`, `file` | An uploaded file from the site's media storage. |
   | `link` | An `https`, `http`, `mailto` or `tel` address, or a path on the site such as `/contact`. Other schemes, `//host` and bare `#fragment` values are refused. |
   | `select` | One value from `options`, a list of 1 to 24 `{"value", "label"}` pairs. A value has 1 to 40 lowercase letters, digits and hyphens. |
   | `reference` | A record in `collectionId`, or an ordered list with `"cardinality": "multiple"`. |

   Options can be added, reordered and relabelled. The API refuses an update that removes an option value.

   A saved field can still change in these ways. The database checks the saved values, drafts and live ones, in the same transaction.

   | Change | Allowed |
   | --- | --- |
   | `helpText`, one line of up to 160 characters shown with the field | Always |
   | `text` to a plain `textarea` | Always |
   | A plain `textarea` to `text` | While no saved text has a line break. Otherwise `409 text_has_paragraphs`. |
   | `required` off | Always |
   | `required` on, also for a new field | While no saved item has the field empty. Otherwise `409 field_is_empty`. False and zero are values. |
   | Any other type | Never. Add a new field instead. |

   Collection definitions belong to the agency. Only agency owners and administrators can read or change them, over HTTP or MCP. Client workspace administrators and agency editors receive HTTP 403. The workspace view reports this as `capabilities.manageCollections`. Everyone with access to the site still edits its items.
4. Use `restrict_editor` with `workspace`, `personId`, `projects`, `sites` and explicit confirmation to restrict an existing editor. This tool cannot make someone an administrator.

## Forms

Turn on the `forms` capability for the site. No Supabase keys or environment settings are needed per site. Submissions live in their own table, separate from the content snapshot. Visitors can only add a submission. Reading, exporting and deleting need a signed-in person whose access the database checks again.

A website can post a custom form before anyone defines it in Source. Send `{"form":"custom-visit","email":"…","name":"…","fields":{…}}` without `revision`. Email and name are optional. A form that sends them inside `fields` works too: a usable `email` and `name` also become the contact details. Fields hold text, numbers, `true`, `false`, `null` or lists of those. Answers are kept as sent, except that `null` is stored as empty text. Labels come from the field names. Once a definition exists for the ID, its rules apply without a rebuild.

| Limit | Value |
| --- | --- |
| Fields in a form with no definition | 40, with up to 5,000 characters each |
| Request size for a form with no definition | 16 KiB |
| Submissions to forms with no definition | 10 per address and 100 per site in 10 minutes |
| Form names with no definition | 32 per site. Later names are grouped as Other forms (`custom-other-forms`), and the name sent is kept in `originalForm`. |
| Submissions that send email | 20 per site in 10 minutes. The rest are stored unread without an email. |
| Stored submissions | No limit. Nothing is deleted automatically. |

Site administrators set up to five default addresses and up to five per form. A form with its own list uses only that list, and an empty list sends nothing. Each address is checked when the email is sent. Someone who can read submissions at that moment gets the answers and a link. Any other address gets a notice without answers. A site with no stored addresses still uses `FORM_INBOX`, which sends a link only.

A form that still has messages can't be deleted (`409 form_in_use`). Delete its messages first.

The [HTTP contract](../http-contract.md) lists the `/forms` and `/usage` routes.

## Shops and customer accounts

Turning on `commerce`, `auth` or `order-history` for a site creates its shop. Nobody runs SQL per site. A site administrator saves the features, Source installs the shop, and only then turns the features on. If the installation fails, the features stay as they were.

Each shop is a private PostgreSQL schema with the same tables, functions, triggers, grants and policies as a dedicated site. Its products, orders, customers, discounts, accounts, saved carts and payment attempts never enter the shared content tables. The schema is not exposed through the Supabase API, and no API role can use it. The API calls three fixed functions that only the service role can run. They find the shop from the website in the request, check the person's current access again, and accept a fixed list of tables and functions.

This isolation is enforced by those functions and the API. Shops still share one database, its connection limit, its backups and one service key. Give a client a dedicated project if their contract requires a separate database.

**Publishing.** Products, categories and content publish in one database transaction under one revision. If either part changed since the review, or fails, neither is published. Staging works the same way. Publication checkpoints hold content only. Products use [record history](record-history.md) instead.

**Copying, archiving and restoring.** A copied site gets its own empty shop. If that installation fails, the copy is still created with those features off. Archiving takes one step. It refuses only while [a person has to act on a payment](../finance.md#archive-or-delete-a-site), or when that can't be checked. In the archived shop the database allows the functions that settle payments already under way, and nothing else. Restoring brings the shop back as it was. `commerce` can't be turned off while the shop has products, nor `auth` while it has customers (`409 capability_in_use`). Turning the features off hides the shop and keeps its orders and settings. Source never deletes a shop.

### Updating shops

`007_shop_template.sql` is generated from `schema/migrations` and `schema/shared/source_shop.sql`, which lists the tables and functions the API may use. After adding a migration or changing that list, run `npm run --silent schema:shops > schema/shared/007_shop_template.sql`. A test fails while the file is out of date. The generator stops if a statement could reach outside one shop.

The [automatic database updates](database-updates.md) run the new `007_shop_template.sql` on the next merge. It updates every shop and the list in one transaction. Never edit a migration that shops already have. The template refuses it.

## Consistency and history

Each CMS record has a workspace, site, collection, ID and JSONB payload. Apply [009_content_capacity.sql](../../schema/shared/009_content_capacity.sql) after 008 to remove the per-site record and byte quotas. The normal SDK live query pages one collection in PostgreSQL. Each page contains only published values. The API can still read from an older installation, which retains its previous limits.

Edits, cross-collection checks, alternate queries, publishing and staging can still read a full snapshot. A commit writes only changed rows if the site generation still matches. Staging sends a single revision to Web as streamed JSON. Database operations, the private renderer and Astro still need enough memory and time to process that revision. Size the database, HTTP proxies and runtime against a representative edit, preview, stage, publish and restore. Keep enough disk for the live values, drafts, checkpoints and backups.

### Writing at the same time

When another write reaches the site first, the API reads the site again and runs the whole operation again, so every check sees the content it saves. Callers don't need to do anything when different items are written at once. This covers creating, saving, deleting, status changes, imports, uploads, publishing and staging. It never runs an operation again over an item that someone else changed or removed in the meantime, even when the request named no version: that is a `409 conflict`. Submissions, orders and customers have tables of their own and don't wait for content writes.

| Response | What to do |
| --- | --- |
| `409 conflict` | The item, or the reviewed queue, changed. Reload it, then decide. |
| `503 busy` | The site kept changing, or the database was too slow to try again. Nothing from this operation was saved. Try again. |
| `503 unavailable` | The database didn't answer. The change may have been saved, so the API doesn't send it again. Check before retrying. |

Each save answers within 17 seconds of reaching the database, inside Source's 20-second limit. The limit is for one save, not a whole request: deleting an asset saves a second time to queue its file, and an update import saves row by row, so both can take longer.

Restoring a whole website isn't run again: it replaces everything based on what the person reviewed, so it returns `409 conflict`.

Editors can review and restore [previous changes to individual records](record-history.md) on their site. The private edit history retains up to 20 versions per editorial record and uses a separate 2 MiB budget per site. Saving a draft leaves the live version untouched.

A reviewed publication can promote the entire queue or only individually reviewed saved drafts and queued changes. The API checks the current site revision and record modification times before committing. A reviewed publication saves a private checkpoint of live values, redirects and custom collection definitions atomically with the new site revision. These are text and structured content snapshots. They exclude binary assets, deployments, credentials, drafts and transaction data. Monitor storage because each publication retains a snapshot. Administrators can use `list_versions`, `get_version` and `restore_item_version` through MCP or `GET` and `POST /api/cms/history`. Restoring one item validates it and leaves the live copy untouched. Recreating a deleted item this way issues a new ID. Review references before publishing. Checkpoints are never deleted automatically. Maintain separate database and asset backups.

Each version records what it was:

| `event` | Meaning |
| --- | --- |
| `production` | Somebody published. |
| `staging` | Somebody published to staging. A private preview build isn't a version. |
| `automatic` | Source published it itself: the first settings of a new website. |
| `restored` | Somebody restored an earlier version. `restoredFrom` says from when. |
| `scheduled` | Reserved. Shared sites can't schedule publishing yet. |

### Restore a whole website

An administrator can put the content back to any version, including a staging one. The API publishes that as a new version, in one transaction. Rebuild the website afterwards, as after any publish.

- Pages, items, site settings and redirects get the values of that version and go live. The values they replace stay in each item's edit history.
- Items added since are unpublished, not deleted. Drafts that were never live stay drafts. Redirects added since are removed, because a redirect can't be unpublished.
- Items deleted since come back under their own ID.
- Collections and fields that no longer exist are skipped. A field added since keeps its live value.
- The media library, products, orders, customers and form messages don't change.

Nothing changes when the restore is refused:

| Code | Meaning |
| --- | --- |
| `409 conflict` | Somebody published or edited in the meantime. Reload and try again. |
| `409 files_missing` | The version uses files that were deleted since. The message says how many. |
| `409 restore_blocked` | Another item uses an address from the version now, or its redirects clash. The message says which. |

Run `bash integration/shared-source.sh` against a disposable local PostgreSQL installation and `npm --prefix tools/source-mcp test` for the stdio contract. The first command also covers published versions, restoring a whole website, form intake, isolation between sites, retries, limits, notifications and a database without `005_forms.sql`. It installs two shops in one database, compares each with a dedicated installation, and checks that no table, function or request crosses between them. The main API test suite covers scope changes, invitations and collection validation.

## Managed hosting

Set the following on the API production deployment. GitHub must be able to read the chosen organization template and generate repositories there. Vercel must have GitHub access to new repositories in that organization. The template must have a main branch, an offline SDK bootstrap and staging build identity support.

| Setting | Purpose |
| --- | --- |
| SOURCE_MANAGED_SITES | Set to 1 to enable managed site creation on shared CMS. |
| SOURCE_GITHUB_ORG, SOURCE_WEB_TEMPLATE | Repository owner and template name. Use a template safe to publish when repositories are public. |
| SOURCE_REPO_VISIBILITY | Choose public or private explicitly. Affects new repositories only. |
| SOURCE_VERCEL_TEAM_ID | Team that owns the website projects. |
| SOURCE_API_ORIGIN, R2_PUBLIC_ORIGIN | Public HTTPS origins without trailing slashes. |
| SOURCE_GITHUB_TOKEN, SOURCE_VERCEL_TOKEN | Sensitive production secrets. Rotate before provider expiry and redeploy the API. |
| SOURCE_PACKAGES_TOKEN | Optional. GitHub personal access token (classic) with only `read:packages`. Setup saves it in a sensitive `NPM_RC` variable on both Vercel projects so a site can install the private `@three-acts/sdk` package. Existing sites are not updated: when adding or replacing the token, change `NPM_RC` on their projects too. |
| SOURCE_STAGING_KEY | Sensitive random master key of at least 32 characters. [Each website's staging and payment credentials](#credentials-derived-from-source_staging_key) come from it, so rotating it means updating all of them. |

Source reserves the site before generating any resources. The admin receives an empty CMS, a repository and two Git-linked projects. Preview builds read public content. Only the staging project's production environment gets its own build credential. Only the production project's production environment gets `PAYMENT_SITE_SECRET`, which signs [payment messages](../finance.md) between the API and the website. Nobody can pay on previews or staging. Keep Vercel system variables enabled. A staging build sends its deployment ID so Source can verify the project, Git link and requested revision. The staging URL is shareable. Until a custom domain is valid, production publishes to the Vercel address recorded during setup. No other Vercel alias is accepted. Once a custom domain is valid, confirm it with **Check DNS and update address**. Production publishing pauses until then, so a build never carries the old canonical address on the new domain.

If setup stops, agency administrators see which provider stopped it and what to do. Fix the cause and choose Retry setup. Provider response text is never stored or shown.

Source records the start time before it asks a provider to create anything. When the reply is lost, setup enters the `reconcile` state and Retry looks for the result:

- **Repository**: adopted only if it has the expected owner, name and visibility, was generated from `SOURCE_WEB_TEMPLATE`, still has its single initial commit and was created between two minutes before and five minutes after the recorded start.
- **Vercel project**: adopted only if it has the exact name and team, is linked to the recorded repository ID on `main`, has the build settings Source uses, serves no custom domain and was created in the same window.
- **Build**: matched by its original operation ID.
- **R2 bucket**: refused if it was created before the site.

When nothing exists, Source waits a minute after the original request and creates it again. In every other case setup stays in `reconcile` and says what doesn't match. Check who owns that resource. Rename it, or delete it if nobody needs it, then retry. An attempt stored without a start time is never adopted. Neither is a resource recorded for another site.

### Credentials derived from SOURCE_STAGING_KEY

The API works these values out and never stores them. To set one by hand, use the immutable workspace key, the site's slug and the Vercel project's ID. Mark the variable as sensitive, for Production only, and redeploy the website.

```sh
# PAYMENT_SITE_SECRET on the production project
printf %s "cedar-house/shop/payments:prj_PRODUCTION" | openssl dgst -sha256 -hmac "$SOURCE_STAGING_KEY"
# STAGING_CONTENT_SECRET on the staging project
printf %s "cedar-house/shop:prj_STAGING" | openssl dgst -sha256 -hmac "$SOURCE_STAGING_KEY"
```

After you change `SOURCE_STAGING_KEY`, checkout and staging builds stop on every managed site until its values match again.

Archiving a site in Source leaves its repository, projects, bucket and hosting binding intact. The public website keeps serving its last build until someone takes it down at the hosting provider.
