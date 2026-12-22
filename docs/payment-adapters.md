# Adding a hosted payment adapter

Stripe is the shipping adapter. An EFT adapter in the [checkout tests](../src/services/finance/checkout.test.ts) exercises another payment method with a local transport. PayFast and Peach Payments are not installed. [Their current documentation](#payfast-and-peach-payments) leaves gaps that this engine cannot safely fill.

## What a website controls

- Choose an installed adapter with the site's `PAYMENT_PROVIDER`. Optionally narrow and order its methods with `PAYMENT_METHODS`, for example `card` on Stripe. The API rejects unknown or duplicate methods.
- Build custom payment controls from `client.commerce.quote(input)`. Use the returned `payment.methods` in order. The optional `payment.provider` is a public identifier for presentation. On a failed quote, stop and offer a retry.
- Send the selected `paymentMethod` with `client.commerce.startCheckout(order, { idempotencyKey })`. Keep one UUID v4 for retries of that exact request, site and account. Store the attempt ID and key through the redirect. Use `client.commerce.getCheckoutStatus(attemptId, { idempotencyKey })` on return. Let the API confirm settlement.
- The existing contract covers single-cart payments with an HTTPS redirect and two-decimal currencies. A flow requiring a browser form POST, embedded client secret, subscription or invoice needs a corresponding typed action and lifecycle before use. Keep provider credentials and settlement decisions on the server.

## What the API controls

1. Implement [HostedPaymentProvider](../src/services/finance/provider.ts) with a stable ID, actual credential mode, supported methods, valid amounts and references, and an opaque credential fingerprint. Register a factory in [registry.ts](../src/services/finance/registry.ts) and list its credential keys for retirement checks. Add a `catalog` with labels, methods and currencies to offer it in Source. Set `status: "sandbox-only"` until sandbox acceptance is complete, and the API refuses live mode. Read credentials from the site-scoped factory callback. Advertise only methods the provider account supports.
2. Start from the immutable reservation facts. Use the attempt ID as the provider idempotency key, include the site and attempt in verifiable metadata, and validate any returned redirect against approved HTTPS origins. This engine uses a ten-minute creation retry window, a 45-minute checkout lifetime and a one-hour discovery delay. A different lifecycle requires explicit handling in the engine and recovery process.
3. Route authenticated callbacks to a fixed adapter ID, preserving the provider's original payload. Verify the signature, account, environment, timestamps and canonical provider facts before returning a session. A delayed transfer remains pending until verification. Return null from `findSession` only after definitive evidence of absence. Throw on ambiguous results so stock stays held.
4. Test replay, cross-site responses, unknown references, lost provider responses, paid and expired callbacks, refunds if supported, and provider changes with an open reservation. Run the provider sandbox end to end before live use. Keep the original adapter, credentials, mode and callback available until all previous attempts settle. The API selects recovery using the stored provider and refuses to retry a reservation through a different adapter.

## PayFast and Peach Payments

Reviewed on 22 December 2026 against the official documentation. The engine holds stock for a bounded time, so an adapter must be able to end a checkout, find a lost one and prove that a payment does not exist.

**PayFast** documents its form and notification signatures. The remaining gaps are in the payment's lifecycle.

- A payment starts when the browser posts a signed form. There is no server-side session, and no expiry field or lifetime is documented. A shopper could pay after the API has released the stock.
- For a one-time payment, only `COMPLETE` is documented. Failed and abandoned payments send no notification.
- The transaction query needs PayFast's own payment ID, which does not exist until someone pays. The transaction history lists merchant IDs, but its sandbox use and how soon a payment appears are not documented, so it cannot prove absence.

Sources: [custom integration](https://developers.payfast.co.za/docs), [API reference](https://developers.payfast.co.za/api).

**Peach Payments** Checkout V2 creates a session on the server and signs webhooks, which suits the engine better.

- `merchantTransactionId` is limited to 16 characters, so it cannot hold the attempt ID. The V2 status lookup needs the `checkoutId`, so a session whose creation response was lost cannot be found.
- No checkout lifetime, expiry field or way to cancel is documented for V2. The status page does not define expired or declined results.
- The published result codes contradict each other. The webhook page lists `000.000.000` as pending.
- Peach recommends Peach Orchestration's Hosted Checkout for new integrations instead of this product.

Sources: [Hosted Checkout V2](https://developer.peachpayments.com/docs/v2-checkout-hosted), [create a checkout](https://developer.peachpayments.com/reference/post_v2-checkout), [checkout status](https://developer.peachpayments.com/reference/get_v2-checkout-checkoutid-status), [webhooks](https://developer.peachpayments.com/docs/checkout-webhooks).

To continue, get written answers from each provider on checkout lifetime, late payments and lookup by merchant reference, together with a sandbox account.

## Repeat the two-site checkout pilot

After SDK contract generation, run `./node_modules/.bin/tsx --test src/commerce/hosted-sites.test.ts` in the SDK. The card and ZAR EFT website clients use identical quote, start and status operations against a local fixture. The fixture drops a response, delays notification, replays an event, expires a checkout and changes the selected provider. Neither return URL controls settlement.

Pair it with `./node_modules/.bin/tsx --test src/services/finance/checkout.test.ts src/services/finance/stripe.test.ts` in the API. These exercise the real payment engine and the signed Stripe adapter using local transports. The EFT fixture is illustrative. Only an installed and verified adapter can serve a live site.
