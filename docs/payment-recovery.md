# Recover interrupted payments

## When online payment is unavailable

If a quote reports `payment_unavailable`, check `GET /api/site/readiness` for the same workspace and site. A 503 response with `error.details.check` set to `payment` points to the site's payment setup. Verify the provider, mode, allowed methods, website return origin and persistent checkout database against [the owner site guide](finance.md). Repeat readiness and request a quote after correcting the setup. An existing payment may still settle during an outage. Use its attempt reference to check the recovery queue before suggesting another payment. Never ask a shopper for their browser key or card information.

`payment_paused` means an agency admin [paused payments](site-settings.md#pause-change-or-retire-payments) in Source. Callbacks and recovery continue, so open payments still settle. If a saved credential can't be read, recovery counts the attempt under `credentials`. Restore `SOURCE_SECRETS_KEY` or enter the credential again.

## Before scheduling recovery

Apply `schema/migrations/20261212093000_payment_recovery.sql` after the Finance migration in every participating site database. This migration also covers attempts created before the upgrade. Keep the credentials for each provider with open attempts available, even after disabling new checkouts.

## Schedule one job per checkout site

Configure the scheduler to send a server-side HTTPS `POST` to `/api/finance/recovery` every minute. A request needs no body. Send `X-Workspace` with the immutable workspace key, `X-Site` with the website slug, and `Authorization` with a Bearer token. Generate an independent, random `FINANCE_RECONCILE_TOKEN` of at least 32 bytes for each site, using its environment prefix. Store tokens only in the API and scheduler secrets. Never put them in a website build or query string.

Each invocation claims up to three due attempts for that site. The database leases each item for two minutes. An interrupted job can resume on the next run after its lease expires. A late worker cannot overwrite the next worker's retry schedule. Adjust the schedule for sites above this capacity and monitor provider limits.

- Attempts with a session reference become eligible after five minutes. A pending session is checked again five minutes later.
- A reservation with no reference becomes eligible after one hour. The provider adapter must confirm payment, failure, expiry or a complete search finding no session before the database can settle or release it.
- A provider error leaves the hold in place. Retry delays increase up to one hour. Credential changes and mismatches retry hourly and warrant investigation. The API selects the original provider from the reservation.
- The response includes counts of checked, paid, failed, expired and pending attempts. Alert on a non-success HTTP response, a missing scheduler heartbeat, nonzero `credentials`, `mismatch` or `unavailable`, and `overdue: true` for any attempt open at least two hours. A verified payment failure is a payment outcome. It does not indicate a worker failure.

## Review the queue

In Source, workspace administrators open **Ecommerce → Orders → Review payments**. Refresh reads the oldest 25 open attempts with IDs, age, provider, retry state and a generic reason for any failure. This view does not expose the customer, payment URL, provider reference, credentials or checkout payload. A server operator can also request `GET /api/finance/recovery` with the same headers, including while commerce is disabled.

Follow [manual reconciliation](finance.md#recover-attempts) for an ambiguous payment. Retain inventory and promotion holds until the provider confirms an outcome. Confirm that a paid order appears exactly once, or that inventory and discounts are released exactly once after a verified failure or expiry, before retiring the provider. A scheduled HTTP job is an external deployment step. Installing the migration alone leaves the worker idle.
