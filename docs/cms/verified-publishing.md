# Verified static publication

Apply `schema/migrations/20261212092000_atomic_publish.sql` to each website database. Deploy the matching API, Source and Web versions together. The hosted publish route requires a reviewed queue of record IDs and modification times.

## Connect a website

1. Source-managed sites deploy from `main`, with a dedicated staging alias. Production uses the Vercel address recorded during setup until a verified custom domain replaces it. For manually configured sites, connect the [Vercel projects and provider access](client-workspaces.md#publishing-destinations). Targeted builds verify the primary serving address of the chosen project. Set the API-side `PUBLISH_VERIFY_ORIGIN` to the production address. A manually connected project can use a verified Vercel alias. Hosted builds require this setting unless `PUBLISH_CANONICAL_ORIGIN` already provides the canonical publication marker. Verified legacy builds without a target always require `PUBLISH_VERIFY_ORIGIN`. Use the same workspace and site prefix as `VERCEL_PROJECT_ID`. For example, use `WORKSPACE_CEDAR__SITE_SHOP_PUBLISH_VERIFY_ORIGIN=https://shop.example.com`. Choose a verified production domain that serves the website directly over HTTPS. Exclude trailing slashes, paths and ports.
2. Configure Web with `CONTENT_SOURCE=api`, `PUBLIC_WORKSPACE`, `PUBLIC_SITE` and `CONTENT_API_ORIGIN` or `API_ORIGIN`. Vercel production and preview builds enable revision checks automatically. On another host set `THREE_ACTS_RELEASE=1` and `VITE_SITE_URL` for a production release. Use `PUBLISH_VERIFY=1` for revision checks alone. Mock builds do not produce publication markers.
3. Rebuild the website. The build reads `/api/site/revision` before loading content and after rendering. If the site or its shared project source changes, the build stops. Both checks compare a SHA-256 digest of the sorted effective feature list with the features baked into the Astro routes and JavaScript. Rebuild to pick up the new publication. For an unchanged revision it writes `/three-acts-publication.json` containing the scoped public revision identifiers. Keep this path available as JSON without redirects, rewrites, authentication or stale edge caching.
4. Publish one reviewed change in a test site, check the live marker and verify the deployed page. Rebuild dependent sites after a shared source publishes.

## Moving the primary domain

In Source, open Settings → Publishing, verify the new domain and review the confirmation before making it primary. The API updates the agency directory from the verified serving primary. If the address update fails, use **Check DNS and update address** after resolving access or connectivity. Environment-managed directories require updating the site's `siteUrl` in `CMS_WORKSPACES`. Payments use this address too. The API calls the website there, and shoppers return there unless the site has its own `PAYMENT_RETURN_ORIGIN`.

A managed website moves from its Vercel address to its first custom domain the same way. As soon as the domain is valid the Vercel address stops being a publishing destination, and production stays unavailable until the address is updated. Rebuild production afterwards so its canonical links use the new domain. Removing the last custom domain returns the site to its Vercel address.

For managed websites, Source synchronizes the verified primary address with the directory and Vercel configuration. For manually configured sites with an explicit API `PUBLISH_VERIFY_ORIGIN`, update it to the new serving origin. Production stays unavailable until it matches. Web's `VITE_SITE_URL` must match that origin unless this site deliberately advertises an alternate canonical. For that case set the site's API `PUBLISH_CANONICAL_ORIGIN` and Web's `VITE_SITE_URL` to the same public HTTPS origin. This override leaves the serving host check in place. Configuration keys on the API use the workspace and site prefix from step 1.

Use **Check again**, then rebuild production. Old builds without the matching canonical marker require a rebuild too. Verify the generated canonical, sharing URL and sitemap. Before removing the old alias, check page-specific canonical overrides, payment returns and any callbacks registered outside Source. Change the webhook address at the payment provider the same day. Until then its messages don't arrive. Domain changes never rewrite those settings.

If the final domain was removed but the directory update failed, reload Publishing. **Clear retired address** prompts for confirmation and checks hosting again before removing the link and default return address. It never repeats the hosting deletion. A partial domain list, a reconnected domain or a changed workspace address stops the repair.

## Publish individual items

Apply `20261212095000_staging_content.sql` and `20261218091000_selected_publication.sql` after the atomic publication migration, including on sites using only full queue publishing. The full queue calls `cms_publish_reviewed_at` to check the live revision and the entire queue in one transaction. The service role can call `cms_apply_selection` to promote the reviewed draft or queued versions in one transaction. An editor changing a selected record or a live revision changing during validation invalidates that review. Unrelated draft and queue edits do not block it.

Selection limits which working copies become public. The website still rebuilds all pages from the resulting published snapshot, so article lists, author pages, the homepage and any other rendering of the same record stay in sync. An unpublished author or other referenced record must be published first or reviewed together with the selected item. An existing live record may still own a slug even when its draft has changed.

A slug is one part of a page's address. An item with a slug of `.` or `..`, one containing `/ \ ? # %` or line breaks, or one over 255 bytes can be saved as a draft but can't be queued, previewed or published. A slug that is already live stays editable unless the website could not build it.

Staging starts from current production values and overlays only the selected changes. Each staging publication replaces the previous staging snapshot. Staging never advances the production revision.

Apply `schema/migrations/20261218105000_article_publication_time.sql` to every site database before deploying this API version. It stores the last article publication time separately so editing or queuing a draft leaves the live article’s structured data and sitemap dates unchanged. For older articles with unpublished edits, the migration uses the live article date or the creation date until the next publication. It leaves the editor’s modification time and version history intact.

## Troubleshooting

If an editor changes a reviewed item, reopen the publish panel and check the changed queue. A transaction promotes the reviewed records in the dedicated database. The rebuild follows that transaction. Retrying a rebuild does not promote more records.

For an unconfirmed build, use **Check status** in the toast or Settings → Publishing on the same browser and site. Source saves the expected revision and server time before requesting a build, then the accepted baseline and deployment ID as they become available. A lost response can be checked without starting a new build. An overlapping set of candidates stays unconfirmed. If browser storage is disabled, keep the tab open. After a day, check the hosting project directly and dismiss the stale check.

The CMS passes the publication revision to `POST /api/deploy`, then includes the returned opaque revision in each status poll. Verification requires an unchanged site and shared source, a matching live JSON marker, and the same deployment across every eligible production alias. A rollback, split aliases, unavailable marker, overlapping builds or a newer publication can leave the run unconfirmed. Check the live website, the site settings above and the latest build before retrying. Projects with more than ten production domains require manual verification. A source revision detects published editorial batches. Direct changes outside that transaction, such as stock updates, do not advance it.
