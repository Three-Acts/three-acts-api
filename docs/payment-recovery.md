# Payment recovery

Most payments settle when the provider's message arrives. The scheduled check covers the ones whose message was lost. The review list has the payments that aren't settled yet, and those that need a person.

## Schedule the check

Schedule one job for the whole API. It covers every shop, on shared and dedicated databases, including shops that are turned off and shops whose site is archived.

1. Apply the [payment migrations](finance.md#set-up-a-site) to every site database.
2. Set `CRON_SECRET` on the API to 32 to 512 random characters, for example from `openssl rand -hex 32`. [Scheduled publishing](cms/scheduled-publishing.md) uses the same secret.
3. Call `GET /api/cron/payments` over HTTPS **every minute** with `Authorization: Bearer <CRON_SECRET>`. Don't send a workspace or site header. The API reads the sites from its own directory.

On Vercel Pro or Enterprise, add both jobs to the API's `vercel.json` and deploy. Vercel sends the secret itself.

```json
"crons": [
  { "path": "/api/cron/publish", "schedule": "* * * * *" },
  { "path": "/api/cron/payments", "schedule": "* * * * *" }
]
```

Vercel's Hobby plan runs jobs once a day, which is too slow. Use another scheduler there.

**Nothing is scheduled until you do this.** The repository's `vercel.json` has no jobs.

### Watch the result

```json
{ "sites": 4, "checked": 2, "paid": 1, "failed": 0, "expired": 0, "pending": 1,
  "credentials": 0, "mismatch": 0, "unavailable": 0, "review": ["cedar-house/shop"] }
```

Send an alert when:

- a run is missing or doesn't answer with 200. `503 payment_check_failed` means that at least one site couldn't be checked. The others were. The API log names the site.
- `credentials`, `mismatch` or `unavailable` isn't zero.
- `review` isn't empty. It names the sites where a payment has been open for two hours, or where money arrived after a checkout ended. If the site is archived, restore it to look at the payment.

### What each run does

- It takes up to three payments per site, the longest waiting first, and checks four sites at a time. If a run stops halfway, the next one continues after two minutes.
- A payment with a provider reference is checked after five minutes, then every five minutes while it is pending.
- A payment without a reference is checked after an hour. Its stock is released only when the provider has proved that no payment exists.
- When the website or provider can't answer, the stock stays on hold and the wait grows to at most an hour. A changed account or a mismatch is tried again every hour.
- A payment that an administrator closed is checked right away, and again every two minutes, for as long as the customer could still pay. This stops when the provider says that the payment failed or expired, when money arrives, or when its time is over. That is one hour after the checkout began, or one hour after you closed it if the provider was still waiting for the money. A payment page closes after 45 minutes. Each check counts as `expired` in the result.
- Any other ended payment is not checked again, because the provider or the elapsed time has ruled out a payment. If the provider still reports money for it, it goes on the review list.

To check one site now, send `POST /api/finance/recovery` with `X-Workspace`, `X-Site` and an administrator's session or the site's `FINANCE_RECONCILE_TOKEN`. The answer has the same counts, and `review` is `true` or `false`.

## Review payments

In Source, these payments are rows at the top of **Ecommerce → Orders**. Open one to see what is wrong and what you can do. Only workspace administrators see them. The API's review list has up to 25 payments, also while the shop is off: first the ended ones that need a person, then the open ones, oldest first.

An ended payment (`failed` or `expired`) is on the list for one reason: the website reported money for it after it ended. Someone has to look at it, whatever its issue is. See [late payments](#late-payments).

`GET /api/finance/recovery` needs a signed-in workspace administrator, because the list names customers. It returns `{ available: false }` for a site without a shop database, or:

```json
{ "available": true, "more": false, "attempts": [{
  "id": "2742e812-2cb8-44be-a003-34b64f48f4d9", "provider": "stripe", "reference": "cs_live_…",
  "status": "expired", "createdAt": "2026-12-22T08:00:00.000Z", "overdue": false,
  "checks": 2, "nextCheck": null, "issue": "late_payment",
  "orderNumber": "TA-1042", "amount": 25, "currency": "USD",
  "customerName": "Ada Byron", "customerEmail": "ada@example.com",
  "items": [{ "name": "Teapot", "quantity": 1 }], "paid": null }] }
```

`amount` is what the order costs. `paid` is `{ amount, currency }` when the provider reported another amount or currency, and otherwise null. `test: true` marks a test payment.

Use `reference` to find the payment in the provider's dashboard. It is `null` when the API never learned it. In that case search the dashboard by date and amount.

| Issue | What it means | What to do |
| --- | --- | --- |
| none | The payment is open and will be checked again. | Wait. A payment page closes after 45 minutes. |
| `unavailable` | The website or its provider didn't answer. | See [below](#when-online-payment-is-unavailable). |
| `credentials` | The website now uses another provider, mode or account. | While the payment is open, put the old account back until it ends, or close it. |
| `mismatch` | The provider reports another amount, currency, attempt or reference. `paid` has the amount if that is what differs. | Compare the payment with the provider. Don't ship anything. |
| `late_payment` | The shopper paid the right amount after the checkout ended. | See [late payments](#late-payments). |

### Close a payment as unpaid

Do this when a payment won't end by itself, for example because its provider account is gone. Look it up at the provider first.

`POST /api/finance/resolve` with `{ "attemptId": "…", "action": "close_unpaid" }`

- The API asks the website first. If the website reports the payment as paid, the API creates the order and answers `409 payment_paid`.
- If the website reports a paid payment that doesn't match the checkout, for example with another amount, the API ends the checkout and releases the stock. It never creates an order from such a payment. The payment moves to the ended ones on the list, so you can refund it at the provider and mark it as handled.
- Otherwise it ends the payment as expired, releases the stock and records who did it.
- If the website can't answer, the payment is closed on your word. One that an earlier check marked as a `mismatch` stays on the list until someone marks it as handled.
- A shopper who still has the payment page open can still pay. Cancel the payment at the provider too, when it allows that. The scheduled check keeps asking until nobody can pay any more, and lists money that still arrives as a late payment.
- If the website stays unreachable for that whole time, only the provider's own message can still report the payment. Check the provider's dashboard yourself.

### Late payments

A payment is late when the provider reports it as paid after the API gave up on it. The stock may have been sold, so the API doesn't create an order. It keeps the provider's reference and lists the payment for review. A payment that doesn't match the ended checkout is listed the same way, with the issue `mismatch` or `credentials`. The shopper still sees that checkout expired.

1. Find the payment in the provider's dashboard with its reference.
2. Refund it there, or contact the shopper and agree on something else. The list has their name, email and items.
3. Mark it as handled: `POST /api/finance/resolve` with `{ "attemptId": "…", "action": "late_payment_handled" }`. The API records who did it, takes it off the list and deletes the customer's details from it. It doesn't come back when the provider reports the same payment again.

A refund of a late payment isn't recorded, because there is no order. A site can't be archived until someone has handled its late payments. See [archiving a site](finance.md#archive-or-delete-a-site).

When a checkout ends unpaid, the API deletes the address and the rest of the checkout details, and keeps the name, email and items in case money still arrives. The scheduled check deletes those 30 days after the checkout ended, unless a late payment still has to be handled.

Both actions need a signed-in workspace administrator. `FINANCE_RECONCILE_TOKEN` can't use them. They answer `{ "attemptId", "status": "failed" | "expired" }`. Repeating one is safe. The first person stays on record.

| Code | Meaning |
| --- | --- |
| `400 invalid_payment_action`, `400 invalid_checkout_attempt` | The request isn't valid. |
| `401`, `403` | Sign in as a workspace administrator of this site. |
| `404 checkout_not_found` | This site has no such payment. |
| `409 payment_paid` | It was paid. Its order is under Orders. |
| `409 no_late_payment` | There is no late payment here. Refresh the list. |
| `503 payment_store_unavailable` | The database didn't answer. Try again. |

### Check a payment with its reference

When the review list has no reference but you found the payment at the provider, send it to the API: `POST /api/finance/reconcile` with `{ "attemptId": "…", "providerReference": "…" }`. The API asks the website for that payment and settles it only if everything matches.

## When online payment is unavailable

Shoppers see `payment_unavailable`. `GET /api/site/readiness` answers 503 with `error.details.check` set to `payment`. The API log says why, in a line that starts with `[payments]`.

| In the API log | Check |
| --- | --- |
| `the site has no usable website address` | The site's address in Source. It must be a public HTTPS address without a path. |
| `PAYMENT_SITE_SECRET is not set for this site` | The variable in the API, or managed hosting for the site. |
| `HTTP 404 without a valid signature` | The website has no payment function. Deploy a version that has one. |
| `HTTP 301`, `302`, `307` or `308 without a valid signature` | The address redirects. Use the final address in Source. A Vercel login page can look the same. |
| `HTTP 401 without a valid signature` | `PAYMENT_SITE_SECRET`, the workspace or the site differs between the API and the website, or a clock is wrong. If the website's log is empty, production asks for a Vercel login. Turn that off. |
| `HTTP 503 without a valid signature` | `PAYMENT_SITE_SECRET` is missing on the website, or was added after the last deployment. |
| `HTTP 503 payments_off` | The website has no provider, or one of its keys is missing. Its own log names the variable. |
| `HTTP 503 provider_unavailable` | The provider failed or refused the key. The website's log says more. |
| `ENOTFOUND`, `ECONNREFUSED`, `ECONNRESET`, `ABORT_ERR` | The website is down or too slow, or its domain is wrong. |
| `payment_store_unavailable`, `payment_return_unconfigured` | The site's database settings, or `PAYMENT_RETURN_ORIGIN`. |

Payments that are already open may still settle. Check the review list before you ask a shopper to pay again.
