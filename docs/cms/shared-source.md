# One Supabase project for editorial sites

Use this mode for agency-managed editorial websites. A new site starts with CMS content and can also use analytics. Keep sites with accounts, transactions, forms, scheduled operations or staging on the dedicated backend. This switch applies to an entire API deployment. Do not enable it on a mixed deployment. R2 storage, private file access, website builds and domain configuration remain separate.

## Install once

1. In a fresh Supabase project install `schema/agency/agency-documents.sql` and `schema/migrations/20261212091000_request_limits.sql`. Grant the API role `select, insert, update` on `public.agency_documents`. Existing agency stores keep their directory and version.
2. Apply `schema/shared/001_source.sql` once for a new database. For an existing installation of the original shared schema, apply only `schema/shared/002_directory_writes.sql` to update the directory trigger for hosted PostgREST. It creates a private schema and projects the existing agency directory into relational tables. Do not install dedicated website migrations here.
3. Back up the current directory and every existing website. Freeze changes before copying. This migration provisions empty sites. It does **not** import records from separate site databases. For populated sites, convert working and live values, preserve IDs, references, media paths and publication state, and reconcile counts and revisions before switching. Keep the old deployment available until verification.
4. Set `SOURCE_SHARED_CMS=1`, `AGENCY_SUPABASE_URL` and `AGENCY_SUPABASE_SERVICE_ROLE_KEY` on the API. Use a server-only Supabase secret. Keep the usual authentication, owner, origins and R2 settings. A first-ever owner still needs the [agency bootstrap](client-workspaces.md). Never put these secrets in Vite or client code.
5. Sign in, create a site in Source, open it and test a private draft. Check `GET /api/site/readiness` with the site's immutable `X-Workspace` and `X-Site` values. Verify public reads separately. For rollback after writes, reconcile changes before restoring a previous deployment. Switching the flag alone does not copy data back.

## Access model

Agency owners and administrators can open every site. Workspace administrators can manage the workspace. Existing editor memberships grant the entire workspace unless explicitly restricted. For clients limited to particular websites, select projects or sites in the invitation dialog in updated Source clients or send the restriction **with the invitation** using the API. An unrestricted invitation grants the entire workspace on acceptance.

- `POST /api/cms/agency/workspaces/{key}/invitations` accepts an editor's email, role and optional `access` object. Use `POST /api/cms/agency/workspaces/{key}/invitations/scoped` for restricted editors. It requires a scope and fails on older deployments. Workspace administrators can detect support through `capabilities.editorAccess`.
- `PATCH /api/cms/agency/workspaces/{key}/members/{personId}/access` replaces an editor's selection. Supply `{"access":{"projects":["campaign"],"sites":["news"]}}` to grant all current and future sites in that registered project plus one site. Two empty arrays grant no sites. Explicit `null` restores workspace access. Administrative roles always have their full scope.
- Browser sessions never get privileged database credentials. Source verifies the signed session and filters its directory and activity. The server-only database function checks the current identity, session generation, membership and grants again. Browser database roles have no table or RPC access. The public projection includes published field values and redirect rules only.

The directory document is the atomic write interface for existing agency commands. A trigger maintains structured people, workspace, project, website, role and grant tables in the same transaction. Never edit the projection directly. Site retirement deactivates its records. Changing a workspace address preserves its key. Public media URLs remain public, including files linked to drafts.

## Manage a schema through MCP

New shared websites start with an empty CMS. Pages, media, redirects and site settings stay available. Earlier websites retain the built-in collections they already had. Dedicated backends are unchanged.

On a new site, declare exactly the editorial collections it needs. A custom collection is visible even with zero records. You can also include built-in definitions by ID alone, for example `{"id":"faqs"}`. Other choices include `testimonials`, `authors`, `article-categories`, `clients` and `services`. Include both authors and article categories with `articles`, and both clients and services with `case-studies` or `composer-examples`. Include the targets of custom references. Omitted built-ins have empty public feeds for template builds and cannot be edited. Existing selections are additive.


Run `npm ci --ignore-scripts --prefix tools/source-mcp`. Register `node /absolute/path/to/tools/source-mcp/server.mjs` as a stdio server. Supply a signed-in Source session through a secret environment variable named `SOURCE_SESSION_TOKEN`. The default API origin is `https://api.threeacts.dev`. Set `SOURCE_API_ORIGIN` only for a trusted deployment. Renew expired sessions and never commit them.

1. Use `create_site` with `workspace`, `site`, `name` and optionally `projectKey`, or use New site in Source.
2. Call `read_site_schema`. Pass the returned version and complete collection list with edits to `update_site_schema`. For a site with no custom collections, a first call might look like this.

```json
{
  "workspace": "studio",
  "site": "journal",
  "expectedVersion": 0,
  "collections": [
    {
      "id": "custom-events",
      "label": "Events",
      "fields": [{"key": "startsAt", "label": "Starts at", "type": "datetime"}]
    }
  ]
}
```

3. Choose **Refresh collections** in the empty CMS or reload the editor. Title and slug are automatic for custom collections. Add optional fields and change labels in place. Removing a field or collection, changing types, or requiring a new field in an existing collection requires a reviewed migration. The API validates up to 16 custom collections with 24 custom fields each. The equivalent HTTP path is `GET` or `PATCH /api/cms/agency/workspaces/{key}/sites/{slug}/schema`.
4. Use `restrict_editor` with `workspace`, `personId`, `projects` and `sites` to restrict an existing editor. This tool cannot make someone an administrator.

## Consistency and history

Each CMS record has a workspace, site, collection, ID and JSONB payload. A request reads one bounded snapshot for collection queries and cross-collection validation. A commit writes only changed rows if the site generation still matches. Refresh and retry HTTP 409 after a concurrent edit. The initial adapter supports up to 3,000 records and 8 MiB of combined JSON payload and file queue per site. Plan database-side pagination before onboarding larger sites.

A reviewed publication saves a private checkpoint of live values, redirects and custom collection definitions atomically with the new site revision. These are text and structured content snapshots. They exclude binary assets, deployments, credentials, drafts and transaction data. Monitor storage because each publication retains a snapshot. There is no automatic restore, retention job or editor-facing undo. To recover a record, review its historical fields against the current schema and related records, save the desired fields as a draft through the normal editor, review and publish. Maintain separate database and asset backups.

Run `bash integration/shared-source.sh` against a disposable local PostgreSQL installation and `npm --prefix tools/source-mcp test` for the stdio contract. The main API test suite covers scope changes, invitations and collection validation.
