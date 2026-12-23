# Payment providers

A provider's adapter is code in the website that uses it. Stripe comes with the SDK. An agent can write another adapter in a website. Nothing changes in the API or in Source.

The website's `docs/payments.md` explains how to choose a provider, set its keys and write an adapter. This page explains what the API relies on, and what we know about PayFast and Peach Payments.

## What the API relies on

The messages are defined in [website-payments.ts](../src/contracts/commerce/website-payments.ts). The API gives the website 3 seconds to describe itself, 15 to start a payment, 10 to look one up and 25 to search for one.

| The adapter must | Otherwise |
| --- | --- |
| Return the same payment when `start` repeats an attempt ID | A shopper could pay twice. |
| Close the payment page at `expiresAt`, 45 minutes after checkout | A shopper can pay after the stock was released. It becomes a [late payment](payment-recovery.md#late-payments). |
| Report a payment's status, amount, currency and attempt ID from the provider in `retrieve` | The API refuses the payment, and the stock stays on hold. |
| Report a payment that ended unpaid as `failed` or `expired` | The stock stays on hold until an administrator closes the payment. |
| Return `null` from `find` only when the provider has proved that no payment exists, and throw when unsure | Stock is released for a payment that someone may still make. |
| Leave a refund out until it is final, and subscribe to the message that says so | The refund isn't recorded. |

The API checks what it can: the account, the attempt, the reference, the amount and the currency. It can't tell whether an adapter reports a wrong status, so test every outcome in the provider's sandbox: paid, declined, abandoned, a repeated start, a lost answer, a late message and a refund.

One payment per cart, on the provider's own HTTPS page, in a currency with two decimals. Embedded forms, subscriptions and invoices need changes to the contract first.

## PayFast and Peach Payments

Neither has an adapter. We reviewed their official documentation on 22 December 2026, without a test account.

The API now keeps a payment that arrives late, and an administrator can close one that never ends. That makes a provider without a closing time possible, but every late payment is work for a person: refund it or agree on something with the shopper. It doesn't replace a lookup. Without one, the API can't learn that a payment was made or that none exists.

### PayFast

PayFast documents how to sign its form and its notifications.

| Finding | What it means now |
| --- | --- |
| The browser posts a signed form to start a payment. There is no session on the server. | `start` must return an address, so the website needs a page of its own that posts the form. |
| No closing time is documented. A shopper could pay after the stock was released. | The payment is kept as a late payment. Someone has to refund it or arrange it with the shopper. |
| For a one-time payment only `COMPLETE` is documented. Failed and abandoned payments send nothing. | Nothing ends an abandoned payment. Its stock stays on hold until an administrator closes it. |
| The transaction query needs PayFast's own payment ID, which doesn't exist until someone pays. | `start` has no reference to return, and `retrieve` can't look up an open payment. |
| The transaction history lists merchant IDs. Its sandbox use, and how soon a payment appears, are not documented. | `find` can't prove that there is no payment. It must throw. |

Late payments solve the second row only. Don't take PayFast live until it can be asked about an unpaid payment, or until the shop accepts closing abandoned payments by hand.

Sources: [custom integration](https://developers.payfast.co.za/docs), [API reference](https://developers.payfast.co.za/api).

### Peach Payments

Checkout V2 creates a session on the server and signs its webhooks, which suits the API better.

| Finding | What it means now |
| --- | --- |
| `merchantTransactionId` holds 16 characters. An attempt ID has 36. | The adapter needs another field that both the status and the webhook return. We haven't confirmed one. |
| The status lookup needs the `checkoutId`. A session whose creation answer was lost can't be found. | `find` must throw. An administrator closes the payment. |
| No closing time and no way to cancel are documented for V2. | A payment can arrive late. It is kept for a person to handle. |
| The status page doesn't define expired or declined results, and the webhook page lists `000.000.000` as pending while other pages don't. | The adapter can't tell reliably which payments ended. Get the list of codes from Peach in writing. |
| Peach recommends Peach Orchestration's Hosted Checkout for new integrations. | Review that product before writing an adapter for V2. |

Sources: [Hosted Checkout V2](https://developer.peachpayments.com/docs/v2-checkout-hosted), [create a checkout](https://developer.peachpayments.com/reference/post_v2-checkout), [checkout status](https://developer.peachpayments.com/reference/get_v2-checkout-checkoutid-status), [webhooks](https://developer.peachpayments.com/docs/checkout-webhooks).

### Next step

Ask each provider in writing how long a payment page stays open, whether it can be paid late, and how to look up a payment by our reference. Ask for a sandbox account too.
