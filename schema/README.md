# CMS schema tooling

The shared database's files are in `schema/shared`. CI runs new ones on every merge to `main`: see [Automatic database updates](../docs/cms/database-updates.md). The migrations described below are for sites with their own database, and are applied by hand.

The source of truth for the CMS's tables is `collectionRegistry` in
`src/domains/cms-schema/registry.ts` (id, fields, system columns, naming).
Everything here is generated from it — never hand-edit generated SQL back
into the registry.

- **`npm run schema:sql`** — prints the full, idempotent
  schema (`create table if not exists`, check constraints, partial unique
  indexes, an `updated_at` trigger, and an RLS example) for every collection.
  Safe to re-run against a fresh or an existing database.
- **`npm run schema:json`** — prints the registry as
  plain JSON, for tools that don't want to import TypeScript.
- **`npm run schema:diff`** — no DB connection: diffs the
  registry against the committed `schema/snapshot.json` (or an empty schema
  if that file doesn't exist yet) and prints the migration SQL to bring an
  existing database in line.
- **`npm run schema:migrate [-- <name>]`** — same diff,
  but also writes `schema/migrations/<timestamp>_<name>.sql` and updates
  `schema/snapshot.json` to match the current registry. Prints
  `-- No schema changes.` and writes nothing if there's no diff.

**Always review generated SQL before running it** (via `psql` or the
Supabase SQL editor) — types, constraints, and destructive changes should be
sanity-checked against your actual data.

Two things the differ can't do safely, so it flags them instead of acting:

- **Destructive drops** (a removed table or column) are emitted as a
  commented-out `-- drop ...` statement with a warning — uncomment only
  after confirming the data loss is intended.
- **Renames** look identical to an unrelated remove + add of a
  differently-named table/column. The differ cannot tell them apart; if you
  renamed something, fold the generated drop/add pair into a manual
  `alter ... rename to ...` yourself.

## Per-site editorial collections

Platform operators can add editorial collections through the site's
`CMS_EDITORIAL_COLLECTIONS` environment variable. Use the existing
`WORKSPACE_<KEY>_` prefix for a named workspace's main site and
`WORKSPACE_<KEY>__SITE_<SLUG>_` for additional sites. Leave it unset
to use the shared registry by itself. Sites may use different field
definitions for the same collection ID. Their records and configuration
remain scoped to each site's existing data store.

```json
[
  {
    "id": "custom-courses",
    "label": "Courses",
    "fields": [
      {
        "key": "summary",
        "label": "Summary",
        "type": "textarea",
        "required": true,
        "format": "rich-text"
      },
      { "key": "startsAt", "label": "Starts at", "type": "datetime" }
    ]
  },
  {
    "id": "custom-lessons",
    "label": "Lessons",
    "fields": [
      { "key": "course", "label": "Course", "type": "reference", "collectionId": "custom-courses", "required": true },
      { "key": "relatedCourses", "label": "Related courses", "type": "reference", "collectionId": "custom-courses", "cardinality": "multiple" }
    ]
  }
]
```

Use the `custom-` prefix and up to 39 characters for each collection ID.
Each collection starts with a required title and unique slug. Give each
additional field a distinct lower camelCase key and a single-line label.
Supported types are `text`, `textarea`, `number`, `boolean`, `datetime`, `image`,
`video`, `file`, `link`, `select` and `reference`. A `select` lists 1 to 24 `options`
as `{"value", "label"}` pairs. The generated SQL checks the stored value against them,
so rerun it after adding an option. A `link` accepts web, email and telephone
addresses or a path on the site.
Only a textarea accepts the optional `rich-text` format. There is no fixed
collection or field count in the descriptor. Allow for the configuration size
and column limits of the target database. Source's regular collection editor
manages the records and their publish queue. Public CMS endpoints serve
published snapshots, so only use the descriptor for data safe to publish.
Keep the descriptor in the site's controlled configuration.

Reference fields use `collectionId` to name a built-in editorial collection
or another collection defined for the same site. Declarations can appear in
either order. Omit `cardinality` for one record ID, or use `"multiple"` for
an ordered list encoded as JSON text. Source shows its existing relationship
picker. The API validates IDs in the selected site's store on save and publish.
Public snapshots contain the stored IDs. To display related records, join the
IDs against the target collection's published records and handle missing items.

Apply `20261212183706_typed_reference_guards.sql` after the FAQ language
migration. For sites with existing editorial extensions, regenerate and
apply the extension SQL below once more using the current descriptor.
This attaches database checks to custom links as well as built-in links.
At the API's default PostgreSQL isolation level (`READ COMMITTED`), a
concurrent save and delete cannot leave a new reference without a target.
To remove a referenced record, first replace its links in drafts and
publish those changes or withdraw the live versions. The migration leaves
earlier missing references for editors to repair.

From the API repository root, generate initial Supabase/Postgres provisioning SQL.

```sh
npm --silent run schema:extensions -- /absolute/path/to/editorial-collections.json > site-editorial-collections.sql
```

Review the generated transaction and apply it to the site's database before
setting the environment variable. It creates namespaced editorial tables,
unique slug indexes and publication functions with explicit service-role
access. Local file stores need only the configuration. After enabling in a
preview environment, verify that Source can see and publish an item and
that an unauthenticated request returns its published snapshot. Check the
database's [Data API settings](https://supabase.com/docs/guides/api/securing-your-api)
if the API's service role cannot see the new table.

For an existing extension, review an explicit migration before adding,
renaming or removing database columns. Include saved snapshots when fields
are renamed or removed, or change between one value and a list, including at file-backed sites. The generator uses
`create table if not exists` and recreates the publish functions from the
descriptor. It cannot infer storage changes inside an existing table.
Unset the environment variable to remove the collection from the API.
The database retains the table, records and reference checks. When retiring
a relationship, include its source and target triggers in the migration.

Changes to built-in collections, operational records, media fields and
storage adapters use the shared code and migration path. Sites
can request those extensions through a reviewed platform change.

## Search indexing settings

Apply both migrations to each dedicated site database. Shared sites need neither.

- `20261222085012_staging-indexing.sql` adds "Allow search engines to index the
  staging site" to site settings, off by default.
- `20261222085702_page-noindex.sql` adds "Hide this page from search engines" to
  page settings, off by default.

Before a migration is applied, the other settings keep saving. Turning the new one on
returns a message naming the migration.

## Published snapshots (Supabase)

The Supabase adapter now uses the same working/live split as the memory and
file stores. Before rolling out this adapter to an existing database, apply
the reviewed `20261106185716_published-snapshots.sql` migration during a quiet
editorial window, then deploy the API. No hosted migration is applied by this
repository change.

The migration adds the configured `published_data` JSONB column to editorial
tables and backfills **only records currently marked published**. An existing
draft or queued row without a prior snapshot stays private until explicitly
queued and published; a historical live version cannot be reconstructed from
working columns. Existing snapshots are never overwritten by a migration
rerun. Standard CMS reads and writes require this migration; a public read
fails rather than serving working values when snapshot storage is absent.

Each editorial table also gets a `cms_publish_<table>()` function. It promotes
queued statuses and captures their current field values in one SQL statement.
Functions use `SECURITY INVOKER`, an empty search path, and qualified table names;
execution is revoked from `PUBLIC` and granted to Supabase's `service_role` when
that role exists. The API keeps that credential server-side. Database owners
retain their usual execution rights on standalone Postgres.

Draft saves retain the previous live snapshot. Explicit unpublish clears it.
Operational site updates patch only their changed keys into the snapshot while
retaining any unrelated editorial draft. Updates are conditioned on the last
read modification timestamp to avoid overwriting a concurrent promotion/edit.
Both editor and public record lists page through response caps, with an ID tie
break, so queue preflight does not miss items beyond the server's response cap.

Verification is split deliberately: the SDK transport contract and generated
SQL have automated tests, and the migration was exercised in disposable local
Postgres with the rollback assertions in `verify-published-snapshots.sql`.
Hosted Supabase configuration, credentials, permissions and network behavior
still require deployment-environment verification. See
`docs/reviews/cms-workflow-audit/supabase-snapshot-evidence.md` for the exact
local proof and its limits.

## Staging snapshots

Apply `20261212095000_staging_content.sql` after the atomic publication
migration in each website database. The staging build reads a separate
`cms_staging_content` row through the API using that site's
`STAGING_CONTENT_SECRET`. Use a unique server-only value of at least
32 random characters for each site. An initial staging publish is required
before the first build can read this row.

Each staging publish replaces the previous snapshot. The transaction
checks all reviewed record versions and the production revision before
writing. Staging keeps the queue intact for a later production publish.
The API streams one authenticated JSON snapshot to Web, omitting analytics
settings. There is no fixed row or byte quota on the staging snapshot.
The database still stores the entire revision together. Check the database
gateway, host timeouts, streaming support, and memory needed by API and Web.

## Editorial publishing and recovery

After the staging migration, apply the following files in order to each
website database. Deploy the matching API, Web and Source revisions together.

| Migration | Purpose |
| --- | --- |
| [091000](migrations/20261218091000_selected_publication.sql) | Publish selected versions against the reviewed live revision |
| [092801](migrations/20261218092801_site-discovery.sql) | Store analytics and crawler settings |
| [095000](migrations/20261218095000_publication_schedules.sql) | Reserve versions and run scheduled publications |
| [103100](migrations/20261218103100_record_versions.sql) | Capture editable record history |
| [104000](migrations/20261218104000_account_access_history.sql) | Record account access changes |
| [105000](migrations/20261218105000_article_publication_time.sql) | Keep public article dates stable while editing drafts |
| [20261222084903](migrations/20261222084903_test_payments.sql) | Record whether a payment was a test |
| [20261222085012](migrations/20261222085012_staging-indexing.sql) | Add the staging indexing setting |
| [20261222085702](migrations/20261222085702_page-noindex.sql) | Add the page setting that hides a page from search engines |
| [20261222093000](migrations/20261222093000_late_payments.sql) | Keep late payments for review and let an administrator close a payment |
| [20261222100000](migrations/20261222100000_payment_review.sql) | Show who a payment to review is from, and what the provider reported. Clear a customer's details 30 days after an unpaid checkout ended |

Follow the [worker setup](../docs/cms/scheduled-publishing.md) to enable
scheduling. Check the first heartbeat before offering scheduled publishing.
See [record history](../docs/cms/record-history.md) for retention and restore
behavior. Rebuild Web to apply published redirects and crawler settings.

## Agency store (Supabase)

`schema/agency/agency-documents.sql` creates the one table the agency store
needs (people, roles, workspaces, invitations and settings). Run it in the
agency's own Supabase project, never a client site's database, then set
`AGENCY_SUPABASE_URL` and `AGENCY_SUPABASE_SERVICE_ROLE_KEY`. See
`docs/cms/client-workspaces.md` for the first-start import.
