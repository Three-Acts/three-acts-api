# Verified static publication

Apply `schema/migrations/20261212092000_atomic_publish.sql` to each website database. Deploy the matching API, Source and Web versions together. The hosted publish route requires a reviewed queue of record IDs and modification times.

## Connect a website

1. Configure the [site's Vercel projects and provider access](client-workspaces.md#publishing-destinations). The API resolves the public HTTPS verification origin from the selected project's verified, directly serving domains on each targeted publish. Legacy deploy hooks called without a target still use the site-prefixed `PUBLISH_VERIFY_ORIGIN`, for example `WORKSPACE_CEDAR__SITE_SHOP_PUBLISH_VERIFY_ORIGIN=https://shop.example.com`. Exclude trailing slashes, paths and ports.
2. Configure Web with `CONTENT_SOURCE=api`, `PUBLIC_WORKSPACE`, `PUBLIC_SITE` and `CONTENT_API_ORIGIN` or `API_ORIGIN`. Vercel production and preview builds enable verification automatically. Other build hosts can set `PUBLISH_VERIFY=1`. Mock builds do not produce publication markers.
3. Rebuild the website. The build reads `/api/site/revision` before loading content and after rendering. If the site or its shared project source changes, the build stops. Both checks compare a SHA-256 digest of the sorted effective feature list with the features baked into the Astro routes and JavaScript. Rebuild to pick up the new publication. For an unchanged revision it writes `/three-acts-publication.json` containing the scoped public revision identifiers. Keep this path available as JSON without redirects, rewrites, authentication or stale edge caching.
4. Publish one reviewed change in a test site, check the live marker and verify the deployed page. Rebuild dependent sites after a shared source publishes.

## Troubleshooting

If an editor changes a reviewed item, reopen the publish panel and check the changed queue. A transaction promotes the reviewed records in the dedicated database. The rebuild follows that transaction. Retrying a rebuild does not promote more records.

The CMS passes the publication revision to `POST /api/deploy`, then includes the returned opaque revision in each status poll. Verification requires an unchanged site and shared source, a matching live JSON marker, and the same deployment across every eligible production alias. A rollback, split aliases, unavailable marker, overlapping builds or a newer publication can leave the run unconfirmed. Check the live website, the site settings above and the latest build before retrying. Projects with more than ten production domains require manual verification. A source revision detects published editorial batches. Direct changes outside that transaction, such as stock updates, do not advance it.
