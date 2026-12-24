# Paid website membership

Three Acts configures [website member roles](website-members.md) on the shop owner's shared Source site. A purchase and a subscription may grant the same role. Signup and manual grants remain independent. Membership suspension immediately hides every protected resource, including during a renewal. Suspension leaves billing alone. Handle refunds and cancellation with the payment provider.

## Enable a site

1. **Apply the shared database updates through at least 011 before rolling out this API to any shared shop.** All shared hosted checkouts use the new reservation function, even on sites without a policy. Complete the shared update sequence through 014. The membership policy, paid grants and received activity use 010, 011 and 012 respectively. Enable authentication on the site. One-time purchases also use the existing commerce and [hosted checkout](payment-adapters.md) setup.
2. Before advertising access, enable the relevant paths below and test a complete sign-in, purchase or subscription, content read and withdrawal on a disposable installation. The sample server environment for workspace key `cedar-house` and site slug `shop` is

   ```dotenv
   WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SUBSCRIPTION_SITE_SECRET=<unique random secret of at least 32 characters>
   ```

   Only recurring subscriptions require this additional secret. For the main site, use `WORKSPACE_CEDAR_HOUSE_` as the prefix. Keep the subscription secret on the API and website server only, separate from the checkout secret, provider keys and other sites. The website reads it as `SUBSCRIPTION_SITE_SECRET` in the example.
3. As an agency administrator, merge these fields into the existing policy, using the correct product UUID, plan key and role ID. See [policy setup](website-members.md#enable-a-website) for the full versioned update.

   ```json
   {
     "products": { "11111111-1111-4111-8111-111111111111": "advanced" },
     "plans": { "monthly": "advanced" }
   }
   ```

   For one-time purchases, publish the mapping **before** offering the item. Removing a mapping leaves existing paid grants intact. Keep subscription receipt processing online while subscriptions are active.

## One-time purchases

A mapped product requires an active signed-in shopper at reservation. The reservation records the buyer's immutable identity and the configured role in a private table. No extra fields travel to the payment provider or the customer's order. Ordinary products retain guest checkout. Simulated checkouts, test payments, late payments, holds and orders placed before setup give no access.

Source checks the settled payment, ownership and refund records each time access is requested. A **successful partial or full refund** withdraws all roles from that checkout because the current refund record has no per-product allocation. A separately paid subscription or another qualifying order still counts. Existing purchases keep their original role when a mapping changes. Retiring that role ends its permissions for everyone.

## Recurring subscriptions

The website's server adapter handles the provider. Source receives the confirmed state. This endpoint does not start or cancel a subscription, charge a card or process a provider's webhook format.

* Before starting checkout, call `GET /api/auth/access` on the server with the member's bearer token and the fixed site's `X-Workspace` and `X-Site` headers. Require a successful response, no suspension and a returned `data.identityId`. Save that identity with the site, provider account and subscription in a durable server-controlled association. Never accept the identity, plan price, payment outcome or revision from the browser. An email or customer profile ID is insufficient.
* Verify the provider webhook, retrieve authoritative current payment state from the expected live account, and match the paid plan, amount, currency and period. Send `active` for a confirmed paid period. For end-of-term cancellation retain the existing paid-through date. Access expires automatically at that instant. Send `revoked` for an immediate cutoff.
* Use an immutable event ID unique to this site. Send a positive, strictly increasing safe integer revision per subscription. If the provider has no revision, serialize retrieval of current state for the subscription and persist each new state with its assigned revision and event ID before sending it. Retrying a delivery reuses its body, event ID and revision. A timestamp rounded to seconds can collide.
* A renewal or plan change sends the full active state with a higher revision. IDs and plan keys are case-sensitive and allow 1–128 ASCII letters, digits, dots, underscores, colons or hyphens. Use UTC timestamps ending in `Z`. Omit `paidUntil` and `plan` on revocation. Extra fields and test mode are rejected.

Example server-side transport using the SDK payment signature helper

```js
import { paymentSignatureHeader, signPaymentMessage } from "@three-acts/sdk/payments";

async function sendVerifiedState(state) {
  // Fixed server configuration. Supply the API origin without /api.
  const workspace = "cedar-house";
  const site = "shop";
  const path = "/api/site/subscriptions";
  const body = JSON.stringify(state);
  const signature = await signPaymentMessage(process.env.SUBSCRIPTION_SITE_SECRET, {
    kind: "website", path, site: workspace + "/" + site, body
  });
  const response = await fetch(new URL(path, process.env.SOURCE_API_ORIGIN), {
    method: "POST", redirect: "error", body, signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/json", "X-Workspace": workspace, "X-Site": site,
      [paymentSignatureHeader]: signature
    }
  });
  if (!response.ok) throw new Error("Subscription delivery returned HTTP " + response.status);
  return (await response.json()).data.result;
}
```

Example verified activation and subsequent revocation payloads

```json
{
  "mode": "live", "identityId": "66666666-6666-4666-8666-666666666666",
  "subscriptionId": "sub_123", "eventId": "evt_1", "revision": 1,
  "status": "active", "plan": "monthly", "paidUntil": "2030-02-01T00:00:00Z"
}
```

```json
{
  "mode": "live", "identityId": "66666666-6666-4666-8666-666666666666",
  "subscriptionId": "sub_123", "eventId": "evt_2", "revision": 2,
  "status": "revoked"
}
```

Sign the exact UTF-8 body at each send. The API accepts up to 64 KiB and checks signatures within five minutes. A database write and its activity receipt commit together. Activity shows received events without member, plan or payment details. Duplicate attempts create no second receipt.

| Result | Adapter action |
| --- | --- |
| `stored` | Acknowledge the new state. |
| `duplicate` | The identical event was received earlier. Acknowledge it. |
| `outdated` | A newer revision already governs access. Acknowledge the older receipt. |
| `unmapped` | Alert Three Acts. This revision grants nothing, replacing any earlier plan. Fix the mapping, reverify and send a new revision. |
| HTTP 400, 401, 403, 404 or 409 | Check format, signature, site, member and revision. A reused event with changed details, reused revision or changed subscription owner is a conflict. |
| Network failure, HTTP 429 or 5xx | Retry with backoff, the same durable event and a fresh signature. |

Reconcile against the provider regularly, including after an outage. Keep a separate alert for unknown plans and failed sends. A repeated event ID acknowledges receipt and cannot replay a grant. Source has no provider credentials to recover a notice the adapter never sent.
