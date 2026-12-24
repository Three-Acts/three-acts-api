# Running a website with Source

Use this setup for a [shared Source installation](cms/shared-source.md). Three Acts configures the website's rules and connections. Workspace administrators use the sections enabled for their site in **Settings**. Source staff roles and website memberships stay separate.

| Need | Three Acts sets up | The client can |
| --- | --- | --- |
| [Website members](website-members.md) | Role names, inheritance, permissions, signup defaults, which roles can be assigned, and private resources with optional owners | Invite people through People, search accounts, assign available roles, suspend and restore one account |
| [Paid access](member-billing.md) | Product and plan mappings, plus a trusted server adapter for recurring subscriptions | Check current roles and suspend access independently of billing |
| [Live values](live-data.md) | Named values, visibility, edit rights and optional capacity | Search, filter and update the allowed values or totals without publishing the site |
| [Website activity](site-automation.md) | Events, filters, approved fields, recipients, credentials, delivery worker and recovery | Review recent activity by status and report failures to Three Acts |

## Rollout notes

**Live payment acceptance is on hold** until Three Acts chooses which providers to offer. The review site is a test fixture. Leave live payment credentials, real recipients and client webhook destinations disabled there. Record the outcome of the provider checks below before accepting live orders.

The shared API needs one scheduled check for all sites using [website activity](site-automation.md). When the first client needs deliveries, configure the authenticated check to run every minute. Each site only needs its own rules and destinations. A site with no deliveries needs no schedule of its own.

## How to set up a site

1. Back up the shared database before merging the API changes. On a push to `main`, the [Database updates job](../.github/workflows/ci.yml) runs after the tests pass. Verify that [updates through 014](cms/database-updates.md) succeeded before rolling out the API. Update 009 lifts the earlier content quotas. Updates 010–014 install membership, paid grants, notifications, live data and settings discovery. Every shared hosted checkout now requires the reservation function in 011, including sites without paid access. Dedicated installations keep their existing checkout path.
2. Deploy the corresponding API and Source versions. Turn on authentication and install the site's own account store for members or reservations. An account-only site can use the shop infrastructure without offering commerce. A portal linked to another site's shop cannot borrow its roles.
3. Use an agency owner or administrator session for setup. The [MCP tools](../tools/source-mcp/README.md) can read and confirm versioned changes to role rules and live definitions. Manage protected resource bodies through the agency API. Configure subscription secrets and outgoing destinations on the server. Verify the workspace and site every time. Set up the authenticated automation worker before enabling delivery rules.
4. Build the public page in Astro. Use the [Web integration guide](https://github.com/Three-Acts/three-acts-web/blob/main/docs/live-data.md) for live values or member content. The public page can contain a sign-in link and an empty placeholder. Keep private content out of page props, published collections, static files and search indexes. Protect a whole page or file at its server if even the page shell or download must be private.
5. Check the client account in Source with the intended workspace role. Settings discovers the enabled sections from the API. Ask the client to try one routine change. A permission error or stale edit should prompt a fresh read. Keep policy, delivery rules and retries with Three Acts.

## Which system answers a request?

* **Reading current information.** An Astro island can refresh a value while the page is visible and use it for a calculation. The website owns its presentation and formula. Validate any binding price or availability again when the customer takes action.
* **Claiming capacity.** The API checks and reserves a quantity in one transaction. Keep the returned result and the original request ID for retries and release. Reservations persist until released. Product checkout already owns its own inventory and holds. Avoid representing the same stock in two counters.
* **Responding to an event.** For a submitted form, new account or settled order, configure one or more emails or signed webhooks. A CRM that requires another format can use a small server adapter. A failed delivery can retry independently. The receiver must deduplicate by delivery ID. Schedule `GET /api/cron/automations` every minute as described in [Website activity](site-automation.md). Alert Three Acts on worker failures and failed actions.
* **Checking access.** One role always carries the same permissions on that site. A member may hold it through signup, a direct assignment, another role, a purchase or a subscription. Ending one grant leaves the others intact. Suspension overrides them on the next protected request. Existing copies cannot be recalled. Paid access requires verified settlement or a signed update from the subscription adapter.

## Before accepting a deployment

Use disposable accounts and the intended provider's test environment. Check access across two sites, a suspension in an open session, an expired subscription with a separate free grant, and direct requests for another account's private data. Inspect the public build for sensitive content. Race two requests for one remaining unit, retry the winner and release it once. Submit a test enquiry and simulate a receiver outage and a lost acknowledgement. Verify both the resulting history and the record at the destination.

Rehearse checkout, recovery, repeated payment notices, refunds and any fulfilment notifications separately for each provider. Test-mode settlements deliberately grant no paid roles and send no live order notifications. Use the local signed fixture for that logic. A partial refund currently removes every purchase grant from that checkout. Settle the client's refund policy before launch.

Run `bash integration/shared-source.sh` and `bash integration/database-updates.sh` with local PostgreSQL on the path for the reproducible database and API checks. The [training pilot](training-pilot.md) is a separate local fixture. Neither local checks nor the pilot establish provider acceptance or production capacity. Measure real catalogue size, peak build memory, database growth, worker backlog and restore time on the intended infrastructure.
