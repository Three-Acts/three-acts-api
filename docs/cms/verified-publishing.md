# Verified static publication

Apply `schema/migrations/20261212092000_atomic_publish.sql` to each website database. Deploy the matching API, Source and Web versions together. The hosted publish route requires a reviewed queue of record IDs and modification times.

## Connect a website

1. Configure the site's Vercel project, token and production deploy hook. Set its API-side `PUBLISH_VERIFY_ORIGIN` using the same workspace and site prefix as `VERCEL_PROJECT_ID`. For example, use `WORKSPACE_CEDAR__SITE_SHOP_PUBLISH_VERIFY_ORIGIN=https://shop.example.com`. Choose a verified production domain that serves the website directly over HTTPS. Exclude trailing slashes, paths and ports.
2. Configure Web with `CONTENT_SOURCE=api`, `PUBLIC_WORKSPACE`, `PUBLIC_SITE` and `CONTENT_API_ORIGIN` or `API_ORIGIN`. Vercel production and preview builds enable revision checks automatically. On another host set `THREE_ACTS_RELEASE=1` and `VITE_SITE_URL` for a production release. Use `PUBLISH_VERIFY=1` for revision checks alone. Mock builds do not produce publication markers.
3. Rebuild the website. The build reads `/api/site/revision` before loading content and after rendering. If the site or its shared project source changes, the build stops. Both checks compare a SHA-256 digest of the sorted effective feature list with the features baked into the Astro routes and JavaScript. Rebuild to pick up the new publication. For an unchanged revision it writes `/three-acts-publication.json` containing the scoped public revision identifiers. Keep this path available as JSON without redirects, rewrites, authentication or stale edge caching.
4. Publish one reviewed change in a test site, check the live marker and verify the deployed page. Rebuild dependent sites after a shared source publishes.

## Moving the primary domain

In Source, open Settings → Publishing, verify the new domain and review the confirmation before making it primary. The API updates the agency directory from the verified serving primary. If the address update fails, use **Check DNS and update address** after resolving access or connectivity. Environment-managed directories require updating the site's `siteUrl` in `CMS_WORKSPACES`. Hosted checkout falls back to this address unless the site has its own `PAYMENT_RETURN_ORIGIN`.

Set the site's API `PUBLISH_VERIFY_ORIGIN` to the new serving origin. Production stays unavailable until it matches. Web's `VITE_SITE_URL` must match that origin unless this site deliberately advertises an alternate canonical. For that case set the site's API `PUBLISH_CANONICAL_ORIGIN` and Web's `VITE_SITE_URL` to the same public HTTPS origin. This override leaves the serving host check in place. Configuration keys on the API use the workspace and site prefix from step 1.

Use **Check again**, then rebuild production. Old builds without the matching canonical marker require a rebuild too. Verify the generated canonical, sharing URL and sitemap. Before removing the old alias, check page-specific canonical overrides, payment returns and any callbacks registered outside Source. Domain changes never rewrite those settings.

If the final domain was removed but the directory update failed, reload Publishing. **Clear retired address** prompts for confirmation and checks hosting again before removing the link and default return address. It never repeats the hosting deletion. A partial domain list, a reconnected domain or a changed workspace address stops the repair.

## Troubleshooting

If an editor changes a reviewed item, reopen the publish panel and check the changed queue. A transaction promotes the reviewed records in the dedicated database. The rebuild follows that transaction. Retrying a rebuild does not promote more records.

For an unconfirmed build, use **Check status** in the toast or Settings → Publishing on the same browser and site. Source saves the expected revision and server time before requesting a build, then the accepted baseline and deployment ID as they become available. A lost response can be checked without starting a new build. An overlapping set of candidates stays unconfirmed. If browser storage is disabled, keep the tab open. After a day, check the hosting project directly and dismiss the stale check.

The CMS passes the publication revision to `POST /api/deploy`, then includes the returned opaque revision in each status poll. Verification requires an unchanged site and shared source, a matching live JSON marker, and the same deployment across every eligible production alias. A rollback, split aliases, unavailable marker, overlapping builds or a newer publication can leave the run unconfirmed. Check the live website, the site settings above and the latest build before retrying. Projects with more than ten production domains require manual verification. A source revision detects published editorial batches. Direct changes outside that transaction, such as stock updates, do not advance it.
