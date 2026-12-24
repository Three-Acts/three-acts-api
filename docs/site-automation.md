# Website activity and notifications

Three Acts configures actions in the API server environment. A workspace administrator can open Activity in Source to check what arrived and which actions ran. Activity contains up to 100 recent entries per website. Each shows a public label, event type, direction, time, status and number of attempts. It omits customer data, raw submissions, internal IDs for orders and members, recipient addresses, credentials and provider responses. Keep labels suitable for clients.

## Enable an active website

1. Use shared Source with `SOURCE_SHARED_CMS=1`. Apply the shared database updates in order, including `schema/shared/012_site_automation.sql` after 011. The form, signup and settlement paths keep their existing database calls when no actions are configured.
2. Set `CRON_SECRET` to a random private value of 32–512 printable non-space ASCII characters. Schedule a server-side `GET /api/cron/automations` every minute using `Authorization: Bearer <CRON_SECRET>`. Monitor the response for site errors, blocked jobs and repeated retries. Each run handles up to eight due actions per active site, four sites concurrently. Scale the schedule to traffic and check the execution timeout.
3. For email, configure the existing site sender, `EMAIL_PROVIDER=resend`, `RESEND_API_KEY` and `EMAIL_FROM`. Use test recipients and a test webhook endpoint during setup. Avoid sending a second email if the form already has inbox notifications to the same recipients.
4. Set the site's `SITE_AUTOMATIONS` JSON array in the API environment. For example, use `WORKSPACE_CEDAR_HOUSE_SITE_AUTOMATIONS` for `cedar-house/main` and `WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_SITE_AUTOMATIONS` for `cedar-house/journal`. Keep it off the website and out of browser bundles. Replace the example address and signing key. Deploy together with the worker. Verify a new test event and a single matching outbound action per selected rule.

```json
[
  {
    "id": "sales",
    "label": "Enquiry sent to sales",
    "event": "form.submitted",
    "form": "contact",
    "when": "reply",
    "fields": ["submittedBy", "email", "company", "message"],
    "action": {
      "type": "webhook",
      "url": "https://adapter.example.test/enquiries",
      "secret": "<replace-with-an-independent-random-signing-key>"
    }
  },
  {
    "id": "new-member",
    "label": "New account",
    "event": "account.created",
    "fields": ["name"],
    "action": { "type": "email", "to": "staff@example.test", "subject": "New website account" }
  },
  {
    "id": "order",
    "label": "Order confirmation",
    "event": "order.paid",
    "fields": ["customerEmail", "orderNumber", "total", "currency"],
    "action": { "type": "email", "to": "@customer", "subject": "Thank you for your order" }
  },
  {
    "id": "packing",
    "label": "Packing request",
    "event": "order.paid",
    "when": "shipping-address",
    "fields": ["orderNumber"],
    "action": { "type": "email", "to": "delivery@example.test", "subject": "Review this order for delivery" }
  }
]
```

## Choose events and fields

Each action needs a unique stable `id` with a lowercase letter followed by up to 63 lowercase letters, digits or hyphens. `fields` selects only the data needed by the recipient. Omit `when` to trigger on every matching event. Treat consent and data selection as part of site setup.

| Event | Input and available fields | Optional condition |
| --- | --- | --- |
| `form.submitted` | Require an exact `form` ID. Choose `form`, `submittedBy`, `email`, `phone`, `company`, `message`, `replyConsent`, `marketingConsent`, `submittedAt` or a named custom answer such as `answer.company`. | `reply` or `marketing` requires that explicit consent recorded by the built-in form. Unknown or absent consent skips the action. |
| `account.created` | A new shop customer registration on the site's own shop. Choose `name`, `email` or `marketingOptIn`. | `marketing` requires opt-in. |
| `order.paid` | First successful live payment settlement, including recovery, excluding demo, late payments under review and already-paid orders. Choose `orderNumber`, `customerName`, `customerEmail`, `total`, `currency`, `itemCount`, `shippingName`, `shippingAddress`, `shippingCity`, `shippingPostalCode` or `shippingCountry`. | `shipping-address` checks for a nonblank shipping address. Verify fulfilment requirements separately. |

Each email goes to one fixed mailbox, or to `@customer` for a paid order with `customerEmail` in the field list. Its body lists the selected fields. A destination that needs specific authentication, field mapping or a custom template can receive a signed webhook through an agency-operated adapter. A verified subscription notice adds a read-only `subscription.active` or `subscription.revoked` entry. A received entry acknowledges the notice. Current member access also depends on the notice revision, expiry, other grants and suspension.

## Receive a webhook

Source issues an HTTPS POST to the fixed public address. Redirects are never followed. Connection-time DNS checks reject private addresses. The body has this shape.

```json
{
  "id": "da0317ed-0452-4a59-b864-f7b46b4e1341",
  "site": "cedar-house/main",
  "event": "form.submitted",
  "createdAt": "2027-01-01T00:00:00+00:00",
  "data": { "email": "visitor@example.test" }
}
```

* Verify `X-Source-Signature` against `v1=` followed by the lowercase hex HMAC-SHA256 of `X-Source-Timestamp`, a literal dot and the exact raw request body bytes. Use the route secret and a constant-time comparison. Reject stale timestamps, for example outside five minutes of the receiver's clock. Timestamps are Unix seconds.
* Check the expected site and event. Persist the unique delivery `id` or `Idempotency-Key` with the receiver's work. Different actions have different IDs. Repeated attempts retain their original ID. Return a 2xx within six seconds after durable acceptance, including for previously accepted IDs.
* Source uses at-least-once delivery with bounded retries. A timeout may follow a successful external action. Confirm the receiver's duplicate handling and retention before replay. The email provider also receives a stable idempotency key. Its deduplication window can be shorter than Source's retry window.

## Failure and recovery

The original transaction records the event and the selected data for each action. A provider outage leaves that transaction intact. Existing submissions, imports and previously settled orders are never backfilled. A malformed configuration records a failed setup action without a payload. Correct the environment and reconcile any missed work from the original records. Disabling a rule or changing its recipient, event, filters or selected fields blocks pending deliveries. Signing keys and labels can change independently.

Each delivery has a one-minute lease. Failures retry after one, five, fifteen and sixty minutes. After five attempts or an unsafe destination, the action fails. The worker clears successful payloads immediately and discards outstanding payloads aged 30 days on the next run for that site. Archived sites are skipped. Before archiving, reconcile outstanding actions and review their stored data. Delivery metadata remains for history and duplicate prevention.

`GET /api/cms/activity` requires a current workspace or agency administrator session. Only a Three Acts agency owner or administrator can make `POST /api/cms/activity` with `{"id":"<failed-delivery-uuid>"}` using the usual workspace and site headers. Check the recipient first. One further series of up to five attempts is allowed for a failed delivery with its payload and original configuration binding intact. It uses the original idempotency key. Successful, expired, already retried, misconfigured or redirected deliveries cannot be requeued.
