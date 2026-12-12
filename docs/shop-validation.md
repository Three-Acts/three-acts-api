# Stock, prices and discount codes

Apply `20261212102021_sellable_products.sql` to each selling site's UTF-8 PostgreSQL database before enabling checkout. Use a quiet period with imports, edits and checkout paused. The migration needs ICU root casing (`und-x-icu`). This preserves non-ASCII codes, including expansions such as Straße → STRASSE. The API stores a single uppercase key with surrounding whitespace removed. Internal spaces are significant. The database rejects unnormalised writes.

If validation stops the migration, the transaction rolls back. Check the database against the site's configured store. Use the reported record IDs in Source to correct these issues before retrying.

- For a duplicate code, review each promotion's dates, limits, value and advertised code. Keep the intended promotion on that code and rename the others. Pausing a promotion does not release its code. Do not merge usage counts or delete a record referenced by a checkout.
- For a price, choose the intended selling price between 0 and 999999.99 with at most two decimal places. For inventory, reconcile stock with active reservations and enter a nonnegative whole count. Correct the version indicated in the error. A live correction requires reviewing and publishing the product. Preserve any unrelated draft work first.
- Rerun until validation succeeds. A product can have more than one problem. File-backed demos need the same review of working and published versions. The API refuses ambiguous redemptions and keeps invalid offers unavailable.

For a tracked product the lower of published and saved working inventory is sellable. Saving one unit against five published makes one available immediately. Raising that draft to three releases two units. Raising it to six makes five available until publication. Reservations and releases change both counts independently. Reload a stale editor before changing stock again.

An empty Stock cell imports as zero. Enter positive stock before publishing In stock or Low stock, or explicitly choose Out of stock or Pre-order. A live preorder takes no stock. Changes to preorder status or price take effect on publication.
