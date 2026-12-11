# Project shopper accounts and orders

A website normally keeps its own shopper accounts, profiles, and order data. A project can link an account portal to the existing store of one storefront. The API authorises those links against the agency registry.

| Responsibility | Storefront owner | Linked portal |
| --- | --- | --- |
| Shopper registration, sign-in and profile | Uses the owner's customer store | Uses the same store through scoped API operations |
| Shopper order history | Reads the signed-in shopper's verified orders | Reads the same shopper's verified orders with Order history enabled |
| Staff People, resets, catalogue, orders, checkout and payments | Runs at the owner | Admin actions and commerce purchases are disabled |
| Assets, editorial and forms | Uses the owner's site scope | Uses the portal's own site scope |

Published editorial reuse is separately configurable through the project's shared-content setting. Private operational records stay behind their API operations.

## Configure a project

1. Register the storefront and its portal under one explicit agency project. Use each site's existing immutable key. Keep distinct credentials and database origins for both sites.
2. Apply the normal API migrations to both databases before promotion. The order ownership migration adds a nullable customer UUID and clears that association if the customer is deleted. The addition preserves existing order rows.
3. Give the owner Auth and Commerce. Give the portal Auth and, if it should show past orders, Order history. A linked portal declines commerce-enabled configuration. Check that the portal has zero rows in its local `customers`, `orders`, `shop_identities`, and `finance_checkout_attempts` tables. If it has existing records, plan a separate ownership migration before linking or create a new portal. The API refuses to switch a populated portal to another store. Pending payments require reconciliation on their original website before activating the link.
4. Configure the approved owner and reader sites at the API. The environment name uses uppercase immutable workspace and project keys with underscores for hyphens. For example, when `cedar-house` owns project `retail`:

   ```dotenv
   WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_SHOP={"sourceSite":"shop","memberSites":["portal"],"sessionVersion":"retail-rollout-01"}
   ```

   `sourceSite` and every `memberSites` entry must belong to that exact project. A project can explicitly enable another portal by adding its key to the list. Unlisted websites retain their existing private store. The version is an operator-managed identifier of 8–80 ASCII letters, digits, hyphens or underscores.
5. Roll out one tested API revision and configuration before publishing portal settings. During the change, fence traffic to older write-capable revisions which still use local portal data. Verify both sites and an unrelated site before switching links to the portal.

## Orders and sessions

A signed-in checkout writes its verified customer UUID. Project history delivers only rows with that shopper's UUID. Rows from guest checkout or previous versions without verified ownership remain visible to authorised owner staff. New protected orders keep this policy after the project is unlinked or a shopper account is deleted. An account's submitted email alone grants no historical access. If existing historical orders need to appear through the portal, establish custody using verified transaction and identity records and review a separate backfill. Never derive that backfill from matching email addresses alone.

Site identifiers route requests. A browser signs in separately on each website. The API verifies the requesting site, the current shared owner configuration and the active customer account before reading or updating protected data. The owner can disable an account to stop it using all linked sites.

Rotate `sessionVersion` on each activation, ownership change, membership change and reinstatement. Before leaving project sharing, set a fresh site-scoped `SHOP_SESSION_VERSION` for the affected websites and remove the project config in the same deployment. For example, a non-main portal can use `WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SHOP_SESSION_VERSION`. This returns the site to its own data with a fresh token key. Have users sign in again after any boundary change. The workspace must reconcile its binding before its owner or any linked portal can be retired. Retain the original Finance route and provider settings until its pending payments have reached a known outcome.

## Verify

- Run `node --import tsx --test src/services/shop/project-shop.test.ts` from the API root with Node 24. It exercises owner and portal credential access, profile edits, realm rotation, activation refusal, site retirement guards, and verified order filtering.
- In a preview with disposable site data, sign in again on the portal after placing an authenticated order on the owner. Compare the shopper ID and order number. Verify the signed-in customer can update the same profile from both sites.
- Try a second customer, an unlisted sibling, another project and another organisation. Try using the storefront's token on the portal. Confirm the portal declines checkout and staff People routes. A guest order carrying the same email should be absent from shopper history.
- Apply the migration with the existing site migration sequence. Hosted PostgREST and production data acceptance still need a preview proving migrations, credentials, database isolation and owner links before cutover.
