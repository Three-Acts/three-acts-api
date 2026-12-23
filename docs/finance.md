# Payments

Each website takes its own payments. Its code chooses the provider, and its Vercel project holds the provider's keys. The API never sees a key, and Source has no field for one.

| Part | What it does |
| --- | --- |
| Website | Starts payments with the provider, looks them up, and receives the provider's webhooks. |
| API | Prices the cart, holds stock and promotions, creates the order, and decides whether a payment matches it. |
| Source | Shows orders, test payments and refunds, and lists payments that need a person. |

## Set up a site

1. Apply these migrations to the site's own database, in this order, after the earlier ones: `20261211100000_finance_checkout.sql`, `20261212093000_payment_recovery.sql`, `20261212111400_verified_refunds.sql`, `20261212112800_checkout_preference.sql`, `20261222084903_test_payments.sql`, `20261222093000_late_payments.sql` and `20261222100000_payment_review.sql`. On a shared installation, apply the current `schema/shared/007_shop_template.sql` once to the agency database instead. See [updating shops](cms/shared-source.md#updating-shops).
2. Set the [site's prices](site-pricing.md). The provider must accept the site's currency.
3. Check the site's address in Source. The API calls the website there. Use the address that serves the site, not one that redirects to it. The API does not follow redirects.
4. Give the API and the website the same key, `PAYMENT_SITE_SECRET`. Source does this for websites it creates. For any other website, generate at least 32 random characters. Set them in the API with the workspace and site prefix, and in the website's Vercel project for Production only.
5. Choose the provider in the website and add the provider's keys there. The website's own `docs/payments.md` has the steps, the variables and the webhook address.
6. Schedule the [payment check](payment-recovery.md#schedule-the-check). Without it, a payment whose webhook was lost keeps its stock on hold.
7. Turn on the shop in Source. Check `GET /api/site/readiness` with the site's `X-Workspace` and `X-Site` headers.
8. Pay with a test card, then refund it. Check the order and the refund in Source.

A website that Source created before it wrote `PAYMENT_SITE_SECRET` doesn't have the variable. [Work out its value](cms/shared-source.md#credentials-derived-from-source_staging_key) and add it by hand.

### API settings

Use the workspace and site prefix, for example `WORKSPACE_CEDAR_HOUSE__SITE_SHOP_PAYMENT_SITE_SECRET`.

| Setting | Use |
| --- | --- |
| `PAYMENT_SITE_SECRET` | The key shared with the website. Managed sites don't need it here. |
| `PAYMENT_RETURN_ORIGIN` | Only when shoppers should return to another address than the site's own. An HTTPS address without a path. |
| `FINANCE_RECONCILE_TOKEN` | Optional. Lets a server check this site's payments. It can't read the review list, close a payment or mark one as handled. At least 32 random bytes. |
| `PAYMENT_PROVIDER` | Not needed on a deployed site. Local work uses the simulator unless this is `website`. An isolated preview can use `mock` together with `PAYMENT_MODE=demo`. See [simulated checkout](simulated-checkout.md). |

### Test and live

The website decides between test and live, and says so in every answer. The API stores the mode with each payment and refuses an answer in the other mode. A test payment can't settle a live order, and a live payment can't settle a test order.

- The quote returns `payment.testMode: true`, so checkout can say that no money is taken. Checkout, status and receipt answers have `payment.testPayment: true`. So do orders in Source and in the shopper's history.
- A test payment adds nothing to a customer's order count, lifetime value or order dates, and can't verify a review.
- It does reserve real stock and use real promotions. Correct both after testing.
- After the website goes live, test payments that were still open close by themselves within three hours, once the [payment check](payment-recovery.md#schedule-the-check) is scheduled.

## How a payment runs

1. The browser asks for a quote. The API asks the website which methods and currencies it takes, and remembers the answer for a minute.
2. The browser starts checkout. The API asks the website again, reserves the stock, fixes the amount, and then asks the website to start the payment.
3. The shopper pays on the provider's page and returns to the site. The return address proves nothing.
4. The provider tells the website, and the website tells the API to look at that payment. The message never says what happened.
5. The API asks the website for the payment. It settles only when the site, attempt, reference, amount, currency, provider and mode all match.

Requests both ways are signed with `PAYMENT_SITE_SECRET`, and so are the website's answers. A signature is valid for five minutes, so the clocks on both sides must be right.

A payment ends once, in one database transaction. Paid creates the order. Failed or expired releases the stock and the promotion. When the API can't tell what happened, the stock stays on hold.

A payment page stays open for 45 minutes. The API can repeat a lost start for ten minutes, with the same attempt ID.

### Requests from the browser

- `POST /api/shop/quote` returns `payment: { mode: "hosted", provider, methods, testMode? }`. A successful quote without `payment` means [simulated checkout](simulated-checkout.md).
- `POST /api/shop/checkout` needs a UUID v4 in `Idempotency-Key`. Keep the key for every retry of the same order. The answer has `payment.attemptId`, `payment.status`, and `redirectUrl` or `orderNumber`. One shopper or guest email can have three open payments per site.
- `GET /api/shop/checkout/status?attempt=<id>` needs the same key, site and shopper. It reads the database only, so it works while the website or the provider is down.

Set up the usual traffic limits for public checkout before you accept live payments.

### Unpaid checkouts hold stock

Stock is reserved when a checkout starts, before anyone pays. The limit of three open payments goes by the email address a guest types, so someone who makes up addresses can reserve every unit of a product without paying. Traffic limits don't prevent this, because a few requests are enough.

A hold ends by itself when the payment page closes after 45 minutes and the provider's message or the [payment check](payment-recovery.md#schedule-the-check) reports it. A checkout that never got a payment page is released by the check after an hour. Without the check it stays held.

A workspace administrator can release a hold sooner:

- Source offers **Close as unpaid** under **Ecommerce → Orders** once a payment has been open for two hours.
- Before that, send `POST /api/finance/resolve` with `{ "attemptId": "…", "action": "close_unpaid" }` for each one. `GET /api/finance/recovery` lists them, 25 at a time. See [close a payment as unpaid](payment-recovery.md#close-a-payment-as-unpaid).

Closing doesn't stop the same person from starting again.

### When checkout is refused

| Code | Meaning |
| --- | --- |
| `payment_unavailable` | The website didn't give a usable answer. See [payment recovery](payment-recovery.md#when-online-payment-is-unavailable). |
| `invalid_text` | The phone number is over 64 characters, the order notes are over 5,000, or either has characters that can't be saved. The message says which. Names, addresses and email have limits too, and answer `validation_error`. |
| `unsupported_payment_method` | The website doesn't offer this method. Ask for a new quote. |
| `invalid_payment_amount` | The total or currency is outside the provider's limits. Currencies without cents are not supported. |
| `payment_credentials_changed` | The website changed its provider account during checkout. The API holds the stock until it knows the outcome. |
| `payment_reconciliation_required` | The payment is more than ten minutes old and its start was lost. The API keeps checking it. |
| `checkout_attempt_limit` | This shopper already has three open payments. |

## Refunds

Refund in the provider's dashboard. The provider tells the website, and the order in Source shows the returned amount. Source can't start a refund.

- Each refund counts once, and only when it succeeded. If the provider later reports it as failed or cancelled, it no longer counts.
- A refund that isn't final yet changes nothing. The provider sends another message when it finishes. The API answers the first one with 202.
- A refund is recorded only when its message arrives. The scheduled check doesn't look for refunds. If one is missing, resend its message from the provider's dashboard.
- The order stays paid and shows both amounts. A full refund closes fulfilment. If that refund is reversed, fulfilment opens again.
- Refunds don't return stock, reopen a promotion or change the customer's totals. A partly or fully refunded order can't verify a new review.

## Change keys, provider or account

- **A new key for the same account** works at once. Payments that already have a payment page still settle. A checkout that was starting at that moment may stay in the review list until someone closes it.
- **Another provider or account** can't answer for open payments. Archive the site, so nobody can start a checkout, and wait two hours for open payments to finish. Change the website, then restore the site.
- **A new `PAYMENT_SITE_SECRET`** must change in the API and the website at the same time. Until both match, checkout is unavailable and messages are refused. The provider sends them again.

Payments keep settling while the shop is off or its site is archived.

## Archive or delete a site

Archiving a site takes one step, also while its shop is selling. New checkouts stop at once, and everything is kept. Payments that were already under way still settle, through the website's messages and the [scheduled check](payment-recovery.md#schedule-the-check). Restoring the site brings the shop back as it was, with the orders that were paid in the meantime. Keep the website online until its open payments have finished, because the API asks it about them.

The API answers `payments_unsettled` while a person has to act first, and says which of these it is:

- Money arrived after a checkout ended. Check it in the [review list](payment-recovery.md#review-payments), then mark it as handled.
- An administrator closed a payment, but the customer's payment page may still be open. Wait at most an hour. The API says how long. If the provider has already said that the payment failed or expired, there is nothing to wait for.

Deleting a workspace is stricter, because nothing settles a payment after that. Archived sites are checked too:

1. Archive every site that sells. Until then the API answers `shop_active`. A shop that is turned off counts as closed too.
2. Wait a minute, so checkouts in progress can finish (`shop_closing`).
3. Wait until no payment is open, and handle what needs a person (`payments_unsettled`). To handle a payment of an archived site, restore the site first.

A site that never had a shop can go at once.

An archived site still records a refund that its website reports. Every other request for the site answers 404 until it is restored.

## Help a guest find an order

The API sends no email after a payment. Check that the site's Contact page has a working mailbox before you accept payments.

1. A guest writes from the address used at checkout, with the date, amount and currency. Never ask for card details, bank statements, passwords, keys or return links.
2. Find the order in Source on the right site. The stored email, date, original amount and currency must all match one paid order.
3. If the payment is still open, check the [review list](payment-recovery.md#review-payments) and ask the guest not to pay again. If nothing matches, or more than one order does, pass it to the person responsible for the site's payments. Never confirm that someone else's order exists.
4. Send only the order number, and only to the email address stored with the order. Ignore any other reply address.

### Guest receipt

The paid status for a guest also has `payment.receipt`: line titles, quantities, line totals, currency, subtotal, discount, tax, shipping and total. It has no address, account or product IDs. Only the browser that started the checkout can read it.

## Email preferences at checkout

When a signed-in shopper changed the checkbox, send `marketingOptInChanged: true` and the chosen `marketingOptIn`. Leave both out otherwise. A guest checkout never changes a member's preferences.

The choice is saved once, when the stock is reserved, even if the payment later fails. Retries and later payment messages don't change it.

## Verify

Use Node 24. The database checks need a local PostgreSQL installation and create their own disposable databases.

```sh
npm ci
npm run typecheck
npm test
bash integration/postgres.sh
bash integration/shared-source.sh
```

The tests run the payment engine against a stand-in website that uses the real signing code. They don't contact a provider. Before launch, pay and refund on the deployed site with test keys.
