# Saved carts pilot

The default cart remains in the browser. To trial a saved cart on a site that already has commerce and shop authentication enabled, use the site's shop owner. For hosted sites, apply the reviewed `schema/migrations/20261212110200_saved_carts.sql` to that site's database first. Local development uses the existing site's data directory when no site database is configured. Run one local API process for that directory.

Set the website's API setting `SHOP_SAVED_CART=true` with the usual workspace and site prefix. Set `PUBLIC_SAVED_CART=true` on its Web build. Both switches are required. Read-only previews skip the pilot. When the cart endpoint is missing during rollout, Web stays in browser-only mode.

## Shopper experience

An empty device cart opens the signed-in shopper's cart. If there are guest items, review the combined quantities first. Combining needs explicit acceptance of the current result. If the stock, applicable code or saved cart changes, the shopper must confirm the new preview. Keeping carts separate leaves the device cart on the browser and opens the saved cart while signed in. Sign-out detaches the saved contents and reveals only any retained guest items. Closing the review leaves both carts untouched.

The merge checks available units, preorder eligibility, exact product options, the distinct line limit and discount eligibility. The cart does not reserve stock. Quote and checkout perform final price, availability and destination checks.

## Storage and failure recovery

`GET /api/shop/cart` returns the active shopper's cart and revision. `POST` accepts save, preview and combine. A stale revision cannot overwrite another device's changes. Different line edits are retried once against a fresh cart. Competing edits go to the shopper for review.

The service-role table holds cart lines, their revision identifiers, an optional code, a timestamp and the last 16 merge receipts (hashes only). Deleting the associated shop identity cascades to the saved cart. In local file mode remove the site's disposable data directory when retiring the fixture. Browser storage retains guest lines and an opaque choice fingerprint. Member cart contents remain in memory on the client.

If guest cleanup fails or a response is lost, retry with the original device cart. A recognized receipt permits cleanup without adding those quantities again. Unacknowledged member edits are temporary. Resolve the save notice before leaving or signing out. A failed cart cleanup after payment does not imply payment failure.
