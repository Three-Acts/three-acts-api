# Hosted payments

Commerce prices the cart in the API. An opted-in site uses Stripe Checkout for one-time card payments. The provider handles card entry. The site's persistent database owns inventory, promotion use, payment attempts and orders. For shared shops, checkout stays on the designated owner storefront.

## Configure an owner site

1. Apply the project ownership and Finance migrations to the site's database. Keep earlier migrations applied so published stock and prices have the expected schema.
2. Enable the site’s commerce capability. Set the site-scoped variables `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. A Stripe restricted API key needs Checkout Sessions create and read access. Keep account credentials in the API environment. Use `PAYMENT_MODE=live` with live credentials in production. For a Vercel preview, use a separate database and `PAYMENT_MODE=demo` with test credentials or explicit `PAYMENT_PROVIDER=mock`. Production rejects simulated payments.
3. Set the site's registered HTTPS origin or `PAYMENT_RETURN_ORIGIN` to the canonical checkout website origin without a path. Success returns to `/checkout/complete?attempt=<id>` and the cart return to `/checkout?paymentCanceled=1&attempt=<id>`. Preview can use its own approved origin, provider account, database and signing secret.
4. Register a Stripe snapshot event destination at `/api/finance/webhooks/stripe/<workspace-key>/<site-slug>` on the shared API. Use the immutable workspace key and registered site slug. Select API version `2026-11-18.endive` and events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`. [Stripe Checkout](https://docs.stripe.com/api/checkout/sessions/create) · [Stripe webhooks](https://docs.stripe.com/webhooks)
5. Verify the opted-in site using Stripe test credentials, a test-mode checkout and the deployed destination. Confirm the order in Source, request the endpoint with a rejected signature, and verify a failed or expired payment returns the held inventory. Hosted provider acceptance needs credentials and observed delivery through this endpoint.

Catalogue currencies are USD, EUR, GBP and ZAR. The API uses two-decimal minor units and rejects a cart below the currency's common floor. Verify Stripe's supported account country, settlement currency and minimums during account provisioning. [Stripe currencies](https://docs.stripe.com/currencies)

See [Adding a payment adapter](payment-adapters.md) for provider selection, supported methods and rollout requirements.

## Start and read checkout

- `POST /api/shop/quote` advertises `payment:{mode:"hosted",provider:"stripe",methods:["card"]}` for an opted-in site. Choose this flow from the server's quote. Use the legacy headerless SDK operation for existing mock sites.
- Send a UUIDv4 `Idempotency-Key` to `POST /api/shop/checkout`. Keep the key for the same shopper and payload when retrying. The API returns an existing attempt for a matching retry and rejects conflicting data or a switch to mock. The site has a limit of three open attempts per authenticated shopper or guest email. Configure the normal edge traffic controls for public checkout before exposing a live payment endpoint.
- The hosted response provides `payment.attemptId`, `payment.status`, a Stripe redirect URL while pending when available, or an order number after verified payment. Keep the ID and key for the return. `GET /api/shop/checkout/status?attempt=<id>` requires the same key, website and shopper context. Guest status exposes a state and a receipt reference. Order details require a verified order owner ID. The browser return URL carries no proof of payment.

## Recover attempts

[Schedule the recovery worker and monitor open payments](payment-recovery.md) for each checkout site.

A stock and promotion reservation commits before the API calls Stripe. The API submits the original facts and the same provider idempotency key on a retry. It can retry Session creation for ten minutes after reservation with the original key. The Session expires 45 minutes after reservation. Signed webhook delivery matches the site, attempt, provider reference, currency and amount. The database enforces a single terminal transition. [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)

- Verified payment commits the order, verified customer's totals and attempt in one database transaction. Verified failure or expiry releases held inventory and promotion capacity. Provider-backed orders can advance to fulfilled or shipped. Payment state, financial fields and deletion stay protected.
- Uncertain provider or database errors leave the reservation open. Webhooks and reconciliation continue after a site disables new checkout provided its Stripe account and signing key remain available.
- A workspace admin can call `POST /api/finance/reconcile` with `{attemptId}`. A server operator can use a dedicated `FINANCE_RECONCILE_TOKEN` of at least 32 bytes. Send its bearer and normal workspace and site headers. If Stripe reports a known Checkout Session, pass its ID as `providerReference` when the database has none. Reconciliation retrieves that reference from Stripe and validates it against the attempt before changing anything.
- If no reference is known after an hour, call reconciliation with the attempt ID alone. The API uses the original Stripe credential to search a bounded creation window with exact attempt/site metadata. A discovered session is handled normally. A fully paginated search confirming absence permits an atomic expiry only while the row is still reserved and unbound. If credentials changed, the search cannot be completed or its results are ambiguous, investigate using Stripe's dashboard and reconcile with the verified Session reference when known. Keep unreconciled reservations protected from a blind release. [Stripe Checkout Session listing](https://docs.stripe.com/api/checkout/sessions/list)
- To retire a site, first turn off new commerce traffic. Keep its registry entry and credentials while reconciling all reserved and pending rows, then remove its Finance environment values and retire the registry entry. Source blocks site and workspace retirement while any configured Stripe or reconciliation credentials remain.
- Refunds, subscriptions and invoicing are separate financial operations outside this card Checkout adapter.

## Verification

Run from a clean API checkout with Node 24. Disposable PostgreSQL verifies the migrations and settlement operations. The HTTP suite uses the real dispatcher and a loopback PostgREST fixture. Adapter tests inject a fixture transport.

```sh
npm ci
npm run typecheck
npx tsx --test 'src/services/finance/*.test.ts' integration/stripe-contract.test.mjs
bash integration/postgres.sh
```

These fixtures cover retry, replay, signed raw webhook routing, customer isolation, rejection of forged CMS changes and stock release. Hosted acceptance also requires observed Stripe responses and the deployed callback.
