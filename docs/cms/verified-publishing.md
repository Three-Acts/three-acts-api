# Verified static publication

Apply `schema/migrations/20261212092000_atomic_publish.sql` to each website database. Deploy the matching API, Source and Web versions together. The hosted publish route requires a reviewed queue of record IDs and modification times.

## Connect a website

1. Configure the [site's Vercel projects and provider access](client-workspaces.md#publishing-destinations). The API resolves the public HTTPS verification origin from the selected project's verified, directly serving domains on each targeted publish. Legacy deploy hooks called without a target still use the site-prefixed `PUBLISH_VERIFY_ORIGIN`, for example `WORKSPACE_CEDAR__SITE_SHOP_PUBLISH_VERIFY_ORIGIN=https://shop.example.com`. Exclude trailing slashes, paths and ports.
2. Configure Web with `CONTENT_SOURCE=api`, `PUBLIC_WORKSPACE`, `PUBLIC_SITE` and `CONTENT_API_ORIGIN` or `API_ORIGIN`. Vercel production and preview builds enable verification automatically. Other build hosts can set `PUBLISH_VERIFY=1`. Mock builds do not produce publication markers.
3. Rebuild the website. The build reads `/api/site/revision` before loading content and after rendering. If the site or its shared project source changes, the build stops. Both checks compare a SHA-256 digest of the sorted effective feature list with the features baked into the Astro routes and JavaScript. Rebuild to pick up the new publication. For an unchanged revision it writes `/three-acts-publication.json` containing the scoped public revision identifiers. Keep this path available as JSON without redirects, rewrites, authentication or stale edge caching.
4. Publish one reviewed change in a test site, check the live marker and verify the deployed page. Rebuild dependent sites after a shared source publishes.

## Publish individual items

Apply `20261212095000_staging_content.sql` and `20261218091000_selected_publication.sql` after the atomic publication migration, including on sites using only full queue publishing. The full queue calls `cms_publish_reviewed_at` to check the live revision and the entire queue in one transaction. The service role can call `cms_apply_selection` to promote the reviewed draft or queued versions in one transaction. An editor changing a selected record or a live revision changing during validation invalidates that review. Unrelated draft and queue edits do not block it.

Selection limits which working copies become public. The website still rebuilds all pages from the resulting published snapshot, so article lists, author pages, the homepage and any other rendering of the same record stay in sync. An unpublished author or other referenced record must be published first or reviewed together with the selected item. An existing live record may still own a slug even when its draft has changed.

Staging starts from current production values and overlays only the selected changes. Each staging publication replaces the previous staging snapshot. Staging never advances the production revision.

Apply `schema/migrations/20261218105000_article_publication_time.sql` to every site database before deploying this API version. It stores the last article publication time separately so editing or queuing a draft leaves the live article’s structured data and sitemap dates unchanged. For older articles with unpublished edits, the migration uses the live article date or the creation date until the next publication. It leaves the editor’s modification time and version history intact.

## Troubleshooting

If an editor changes a reviewed item, reopen the publish panel and check the changed queue. A transaction promotes the reviewed records in the dedicated database. The rebuild follows that transaction. Retrying a rebuild does not promote more records.

The CMS passes the publication revision to `POST /api/deploy`, then includes the returned opaque revision in each status poll. Verification requires an unchanged site and shared source, a matching live JSON marker, and the same deployment across every eligible production alias. A rollback, split aliases, unavailable marker, overlapping builds or a newer publication can leave the run unconfirmed. Check the live website, the site settings above and the latest build before retrying. Projects with more than ten production domains require manual verification. A source revision detects published editorial batches. Direct changes outside that transaction, such as stock updates, do not advance it.
