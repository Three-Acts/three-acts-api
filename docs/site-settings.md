# Site settings saved in Source

Source can hold a site's pricing, payment provider, email sender and credentials, so a site doesn't need its own environment variables. Each section is used when it is saved. Otherwise the site's environment variables apply as before. A saved section replaces all of its variables, so the two are never mixed. The credentials of one payment provider belong together in the same way. Once any is saved, none is read from the environment.

Pricing can be changed by anyone who manages the workspace's sites. Payments, email and credentials are for agency owners and admins only.

## Before saving credentials

Set `SOURCE_SECRETS_KEY` on the API to at least 32 random characters. Without it, credentials are refused with `503 secrets_unconfigured` and everything else works.

Each credential is encrypted with AES-256-GCM and bound to its workspace, site and name. A value copied to another site can't be opened. No response, log or error contains a credential. Reads return only its name and when it was saved.

Keep a secure copy of the key. If it is lost or changed, saved credentials stop working with `secret_unreadable`. The API does not fall back to the environment, because that could take payments into another account. Restore the key or enter each credential again.

## API

`GET` and `PATCH /api/cms/agency/workspaces/<key>/sites/<site>/config`

```json
{
  "version": 4,
  "shop": { "currency": "ZAR", "vatRate": 0.15, "pricesIncludeVat": true, "shipping": {} },
  "payments": { "provider": "stripe", "mode": "test", "methods": ["card"], "refunds": true },
  "email": { "from": "Shop <orders@example.com>", "replyTo": "help@example.com" },
  "secrets": {
    "STRIPE_SECRET_KEY": { "set": true, "updatedAt": "2026-12-22T08:00:00.000Z" },
    "STRIPE_WEBHOOK_SECRET": { "set": true, "updatedAt": "2026-12-22T08:00:00.000Z" }
  },
  "source": { "shop": "stored", "payments": "stored", "email": "stored",
    "credentials": { "STRIPE_SECRET_KEY": "stored", "STRIPE_WEBHOOK_SECRET": "stored", "RESEND_API_KEY": "environment" } },
  "providers": [],
  "encryption": true
}
```

`shop`, `payments` and `email` hold the values in use, or `null`. `source` is `stored`, `environment` or `none`. `source.credentials` says the same for each supported credential. For `RESEND_API_KEY`, `environment` means the agency’s key. `secrets` lists saved credentials only. A site admin who isn't an agency admin receives `version`, `shop` and `source.shop`.

A change sends `expectedVersion` and any of `shop`, `payments`, `email` and `secrets`. Each section is replaced as a whole. `null` clears a section or a single credential. If someone else saved first, the API answers `409 config_changed`. See [site pricing](site-pricing.md) for the `shop` fields.

## Payments

`mode` is `test` or `live`, and credentials must match it. Hosted test mode needs the [test payments migration](finance.md#test-payments). The provider's webhook, database and return origin are set up as described in [hosted payments](finance.md).

### Pause, change or retire payments

Send `payments` with `"paused": true` to stop new checkouts. Quotes and new checkouts answer `503 payment_paused`. Open checkouts, callbacks and recovery continue. Leaving `paused` out keeps the current state, and `false` resumes payments.

Changing or clearing the provider, mode or a credential in use needs three things. The same applies to deleting the site or its workspace.

1. Payments are paused (`payments_active`).
2. A minute has passed since the pause, so checkouts already in progress have finished reserving (`payments_pausing`).
3. No payment is still open (`payments_unsettled`). If the API can't check, it changes nothing (`payment_attempts_unavailable`).

Methods, refunds and credentials that were never set can change at any time.

Save all of a provider's credentials in one request. The API refuses to leave only some of them saved.

To move a site from environment credentials to saved ones:

1. Save the same `payments` settings with `"paused": true`. The environment credentials stay in use.
2. When the pause has settled, save all of the new credentials, then resume payments.
3. Remove the old credentials from the API environment.

Saved credentials can't be removed while the environment still holds any for that provider (`credentials_in_environment`), because payments would switch to that account. Remove them from the environment first.

### Replace a compromised credential

An agency admin can send new credentials with `"confirmCompromised": true` to replace them at once. Every credential that changes needs a new value in the request. For a site that still uses environment credentials, send all of them. The provider and mode can't change in the same request. The response adds `affectedPayments` with the `total` and up to 1,000 open attempts, each with its ID, provider and payment reference. Check each one with the provider, because payments started with the old credential may no longer settle automatically.

## Email

A saved sender is used for emails from that site, such as form replies and shopper account links. Save `RESEND_API_KEY` to send through the site's own Resend account. Without it, the agency's key is used, and the sender's domain must be verified in the agency's account. A saved key can't be removed while the sender is still saved (`email_sender_active`), because the sender would move to the agency's account. Clear both, then save the sender again if you want that. A duplicated site leaves out a sender that used its own key. Sites without a saved sender use the agency sender. Invitations and editor emails always use the agency sender.
