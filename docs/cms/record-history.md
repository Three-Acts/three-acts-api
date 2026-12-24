# Record history

## Shared editorial sites

Pages, site settings and custom collections save previous editable values in the private portion of each record's JSONB payload. The shared backend uses the existing site transaction and needs no additional SQL installation. Only authorized editors of the site can read this history. It starts at the next content change. Ordinary reads, public pages, staging and publication checkpoints exclude edit history. Shared redirect rules have no edit history because public reads include the rule.

Shared sites retain up to 20 versions per record. The most recent versions that fit take priority within a 2 MiB budget per site. The budget is independent of the catalogue and file queue after shared database update 009. A large version may be skipped. Deleting a record removes its edit history. Administrators can also review published versions and [restore a whole website](shared-source.md#restore-a-whole-website) to one. The values that such a restore replaces are saved here too.

A site with a [shop](shared-source.md#shops-and-customer-accounts) keeps product and discount history in the shop, as on a dedicated site.

## Dedicated sites and local stores

For each dedicated site, apply [the record versions migration](../../schema/migrations/20261218103100_record_versions.sql) to its dedicated Supabase database before enabling the history client. The migration installs triggers on the existing editorial tables, discounts and redirects. Future custom editorial tables get the same trigger through `npm run schema:extensions`. History starts with the first content change after installation. There is no backfill.

The database writes the previous editable values in the same transaction as the edit. A failed save leaves no version. Only the API service role has client access to this table. The local file backend keeps versions alongside records in the same atomic JSON file and reads older files without a conversion step. The memory backend keeps them for the life of the store.

Each record retains previous versions while it exists. Deleting the record removes its history. Include the history table in site backups and monitor its size, particularly for sites with frequent edits to long articles. To test migration behavior locally, run `bash integration/postgres.sh` against its disposable cluster.

## Reviewing and restoring

Both operations use the same site, collection feature checks and editor permissions as ordinary record changes. Discounts require commerce management access. A version belongs to one collection and record. History is private and never part of the published content API.

1. Read `GET /api/cms/collections/:collectionId/records/:recordId/history?offset=0` for a newest-first page of previous versions. Each entry contains `id`, `createdAt` (the prior record modification time) and `values`. Compare those values with the working record. While `hasMore` is true, advance the offset by the number returned. A page contains up to 20 versions and may be shorter for large records.
2. Send `POST` to the same path with `versionId` and the current record's `expectedModifiedAt`. The server reloads the snapshot, checks managed files and uses the normal save path with validation, references, unique fields and optimistic locking. A conflicting write returns HTTP 409. Reload before retrying.
3. The returned `record` is the saved result. An editorial restore leaves the published snapshot untouched. Changed values become a draft unless they exactly match that live snapshot. Restoring a redirect or discount is an immediate configuration edit. Restoring another version creates a new entry for the displaced values. Restoring identical content does nothing.

Updates from imports participate in this history. Status changes alone do not. Restores preserve current stock, availability, redemption counts, redirect metrics, static route paths and generated or read-only fields. They skip fields removed from the current schema or added after the historical version. Orders, customers, product reviews, form submissions and media files are outside this record history.
