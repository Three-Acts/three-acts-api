# Hosted payments

Commerce prices the cart in the API. An opted-in site uses Stripe Checkout for one-time card payments. The provider handles card entry. The site's persistent database owns inventory, promotion use, payment attempts and orders. For shared shops, checkout stays on the designated owner storefront.

## Configure an owner site

An agency admin can save the provider, mode, methods and credentials in Source instead of setting variables. See [site settings](site-settings.md). A saved section replaces the matching variables below. The database, return origin and webhook destination are set up the same way.

1. Apply the project ownership and Finance migrations to the site's database. Keep earlier migrations applied so published stock and prices have the expected schema.
2. Enable the site’s commerce capability. Set the site-scoped variables `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. A Stripe restricted API key needs Checkout Sessions create and read access. Keep account credentials in the API environment. Use `PAYMENT_MODE=live` with live credentials in production. For a Vercel preview, use a separate database and `PAYMENT_MODE=demo` with test credentials or explicit `PAYMENT_PROVIDER=mock`. Production rejects simulated payments. It runs a provider’s test mode only when an agency admin saves that mode in Source.
3. Set the site's registered HTTPS origin or `PAYMENT_RETURN_ORIGIN` to the canonical checkout website origin without a path. Success returns to `/checkout/complete?attempt=<id>` and the cart return to `/checkout?paymentCanceled=1&attempt=<id>`. Preview can use its own approved origin, provider account, database and signing secret.
4. Register a Stripe snapshot event destination at `/api/finance/webhooks/stripe/<workspace-key>/<site-slug>` on the shared API. Use the immutable workspace key and registered site slug. Select API version `2026-11-18.endive` and events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`. [Stripe Checkout](https://docs.stripe.com/api/checkout/sessions/create) · [Stripe webhooks](https://docs.stripe.com/webhooks)
5. Verify the opted-in site using Stripe test credentials, a test-mode checkout and the deployed destination. Confirm the order in Source, request the endpoint with a rejected signature, and verify a failed or expired payment returns the held inventory. Hosted provider acceptance needs credentials and observed delivery through this endpoint.

Catalogue currencies are USD, EUR, GBP and ZAR. The API uses two-decimal minor units and rejects a cart below the currency's common floor. Verify Stripe's supported account country, settlement currency and minimums during account provisioning. [Stripe currencies](https://docs.stripe.com/currencies)

See [Adding a payment adapter](payment-adapters.md) for provider selection, supported methods and rollout requirements.

## Start and read checkout

- `POST /api/shop/quote` advertises `payment:{mode:"hosted",provider:"stripe",methods:["card"]}` for an opted-in site. Choose this flow from the server's quote. A successful quote without payment options selects [simulated checkout](simulated-checkout.md).
- Send a UUIDv4 `Idempotency-Key` to `POST /api/shop/checkout`. Keep the key for the same shopper and payload when retrying. The API returns an existing attempt for a matching retry and rejects conflicting data or a switch to mock. The site has a limit of three open attempts per authenticated shopper or guest email. Configure the normal edge traffic controls for public checkout before exposing a live payment endpoint.
- The hosted response provides `payment.attemptId`, `payment.status`, a Stripe redirect URL while pending when available, or an order number after verified payment. Keep the ID and key for the return. `GET /api/shop/checkout/status?attempt=<id>` requires the same key, website and shopper context. Guest status exposes a state and a receipt reference by default. Account order details require a verified order owner ID. The browser return URL carries no proof of payment.

## Recover a guest order number

Site support owns guest reference recovery. Settlement schedules no application email. Provider email settings vary by site. Verify the support mailbox on the storefront’s Contact page before accepting payments.

1. From any browser, the guest can open **Contact** and email support from the checkout address with the payment date, amount and currency. Never request card details, bank statements, passwords, payment keys or return links.
2. An authorised operator checks the correct storefront in Source. Match the stored checkout email, local payment date, original amount and currency. A finance operator must verify one matching paid attempt with principal `guest`, its matching provider reference and one linked order. An empty customer ID alone is insufficient because a closed account can lose that link.
3. If a payment is pending, investigate through [payment recovery](payment-recovery.md) and advise against paying twice. Never issue a paid reference for failed or expired attempts. If matches are absent, ambiguous or contradictory, escalate privately to the site’s finance operator. Never guess or confirm another order’s existence.
4. Verify control with a fresh challenge sent to the **stored** checkout mailbox through the site’s support process. After verification send only the order number to that address. Never trust a supplied Reply-To, include order details, or grant account access. Reuse the same case for repeats and check its resolution before replying. Replayed settlement cannot generate another order or notification.

### Optional guest receipt

Set `PAYMENT_GUEST_RECEIPT=true` on the owner site to include `payment.receipt` on a bound paid guest status read. The projection contains only line titles, quantities, line totals, currency, subtotal, discount, tax, shipping and original total. The original tab can save a text copy. If the projection is unavailable the confirmation retains its reference. Refresh the original URL in the same tab to retry. For a lost binding use Contact. No address, account or product identifiers are added.

## Email preferences at checkout

Apply `20261212112800_checkout_preference.sql` before deploying the checkout form. For a signed-in buyer who edited the checkbox, send `marketingOptInChanged: true` and the chosen boolean `marketingOptIn`. Omit both for untouched or prefilled values. Guest checkout never changes a member’s preferences.

The accepted reservation saves the choice once, even when payment later fails or expires. A rejected reservation changes nothing. A simulated order saves the choice on acceptance. A buyer can change it again in Profile. Retries and payment events leave later edits intact.

## Recover attempts

[Schedule the recovery worker and monitor open payments](payment-recovery.md) for each checkout site.

A stock and promotion reservation commits before the API calls Stripe. The API submits the original facts and the same provider idempotency key on a retry. It can retry Session creation for ten minutes after reservation with the original key. The Session expires 45 minutes after reservation. Signed webhook delivery matches the site, attempt, provider reference, currency and amount. The database enforces a single terminal transition. [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)

- Verified payment commits the order, verified customer's totals and attempt in one database transaction. Verified failure or expiry releases held inventory and promotion capacity. Provider-backed orders can advance to fulfilled or shipped. Payment state, financial fields and deletion stay protected.
- Uncertain provider or database errors leave the reservation open. Webhooks and reconciliation continue after a site disables new checkout provided its Stripe account and signing key remain available.
- A workspace admin can call `POST /api/finance/reconcile` with `{attemptId}`. A server operator can use a dedicated `FINANCE_RECONCILE_TOKEN` of at least 32 bytes. Send its bearer and normal workspace and site headers. If Stripe reports a known Checkout Session, pass its ID as `providerReference` when the database has none. Reconciliation retrieves that reference from Stripe and validates it against the attempt before changing anything.
- If no reference is known after an hour, call reconciliation with the attempt ID alone. The API uses the original Stripe credential to search a bounded creation window with exact attempt/site metadata. A discovered session is handled normally. A fully paginated search confirming absence permits an atomic expiry only while the row is still reserved and unbound. If credentials changed, the search cannot be completed or its results are ambiguous, investigate using Stripe's dashboard and reconcile with the verified Session reference when known. Keep unreconciled reservations protected from a blind release. [Stripe Checkout Session listing](https://docs.stripe.com/api/checkout/sessions/list)
- To retire a site, first turn off new commerce traffic. Keep its registry entry and credentials while reconciling all reserved and pending rows, then remove its Finance environment values and retire the registry entry. Source blocks site and workspace retirement while any Stripe or reconciliation credentials remain in the environment. Payments saved in Source must be [paused with nothing open](site-settings.md#pause-change-or-retire-payments).
- Issuing refunds, subscriptions and invoicing remain external operations.

## Test payments

Apply `20261222084903_test_payments.sql` before saving test mode for a hosted site. Until then the API refuses that mode with `503 test_payments_unavailable`. The reservation records the provider's mode, and settlement copies it to the order. A payment verified in another mode cannot settle the attempt.

- The quote returns `payment.testMode: true` so checkout can say that no money will be taken. Checkout, status and receipt responses return `payment.testPayment: true`. Orders in Source and in shopper history have `testPayment: true`.
- A test payment adds nothing to the customer's order count, lifetime value or order dates, and cannot verify a review.
- It still reserves stock and uses promotions like a live order, so correct those after testing on a site with real stock.

Attempts made before the migration have no recorded mode and settle as before.

## Optional reconciliation of external card refunds

Apply `20261212111400_verified_refunds.sql` before deploying. For an opted-in site set `PAYMENT_REFUNDS=true` and subscribe the existing signed Stripe destination to [refund.created, refund.updated and refund.failed](https://docs.stripe.com/api/events/types). Keep the original credentials and callback active for payments subject to refunds. Verify test-mode delivery before enabling a live environment.

The adapter matches the signed [refund](https://docs.stripe.com/api/refunds/object) to its [Checkout Session by PaymentIntent](https://docs.stripe.com/api/checkout/sessions/list). Each provider refund ID counts once. Only `succeeded` counts toward returned money. A verified `failed` or `canceled` state for that ID takes precedence over a success, even when delivered first. Other statuses have no monetary effect. Investigate failed deliveries and mismatches. If a refund arrived before settlement, reconcile the original attempt and redeliver the signed refund event. A payment status lookup alone does not import refunds.

The attempt remains paid. `payment.refund` reports original and returned amounts on subsequent confirmations, including when itemisation is disabled. A saved receipt reflects the status when saved. History retains original lines and total. A full refund closes fulfilment, and reversal restores its prior state. Refunds do not restock items, reopen discounts, or recalculate gross customer totals. Only `paid` orders verify new product reviews. Neither `partially_refunded` nor `refunded` qualifies because refunds lack item allocation. Existing moderation decisions remain unchanged.

## Verification

Run from a clean API checkout with Node 24. Disposable PostgreSQL verifies the migrations and settlement operations. The HTTP suite uses the real dispatcher and a loopback PostgREST fixture. Adapter tests inject a fixture transport.

```sh
npm ci
npm run typecheck
npx tsx --test 'src/services/finance/*.test.ts' integration/stripe-contract.test.mjs
bash integration/postgres.sh
```

These fixtures cover retry, replay, signed raw webhook routing, customer isolation, rejection of forged CMS changes and stock release. Hosted acceptance also requires observed Stripe responses and the deployed callback.
