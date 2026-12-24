# Live data

Use a site key for data a page needs at request time, such as a current rate, a timetable or a number of available places. Changing a value takes effect on the next request without republishing the site. The website controls presentation and calculations. A displayed count is a snapshot. Only a successful reservation claims capacity.

## Setup

Use shared Source and apply the [database updates](cms/database-updates.md) in order, including [013](../schema/shared/013_live_data.sql) for live data and [014](../schema/shared/014_site_services.sql) for Source discovery. Use the usual `X-Workspace` and `X-Site` headers. Private reads and reservations require the site's own installed shop and enabled auth, as for [website members](website-members.md). Linked portals cannot use another site's memberships here.

An agency owner or administrator defines a key with `PUT /api/cms/live` in a CMS session. For example, the following definition publishes a rate and opens twelve places to members with the specified permission.

```json
{
  "key": "studio",
  "label": "Studio",
  "value": 40,
  "capacity": 12,
  "permission": "studio.book",
  "editable": true,
  "version": 0
}
```

* Use a lowercase key of up to 80 letters and digits, starting with a letter. Single hyphens can separate parts. Label it for the client.
* Use a JSON value of up to 65,536 bytes and 16 levels of nesting. Use safe numeric values, for example integer minor units for prices. Do not put credentials here. Render text as data and validate it before use.
* Set `capacity` to null for a read-only website value. Otherwise supply an integer from 0 through 2,147,483,647. The initial available quantity equals capacity. This counter is independent of shop stock, orders and checkout. Continue using the shop's own stock and hold APIs for products.
* Set `permission` to a permission in the site's member policy. An ungranted permission blocks access. Null makes a value public. Omitting the field on creation also makes it public. Omitting it on update keeps the current setting. Anyone can read a public value. All reservations require a signed-in active account.
* Use `version` zero to create. Every successful change increments the version, including reservations. Read the latest version before updating. A 409 conflict requires reviewing the new state.

## Client operations

Site administrators can read `GET /api/cms/live` and change an editable item using `PATCH /api/cms/live` with `key`, `version` and the desired `value`, `capacity`, or both. They can only change a scalar of the same type (number, boolean or string up to 4,096 characters) or adjust an existing numeric capacity. Capacity cannot fall below the number already reserved. To delegate only capacity editing, use a structured or null value with `editable` true. Choose `editable` false to lock both fields.

The response includes `configured` and an array of `items`. For workspace administrators, locked and structured values return `value: null` with `redacted: true`. Permission names stay private to the agency. Agency administrators can also read `GET /api/cms/live?definitions=1` to inspect settings without values.

## Website requests

Use `GET /api/site/live/studio` for a snapshot. Each response contains `key`, `value`, `available` and `version`. Availability is null when capacity is disabled. Keep private data out of public builds and caches. Recheck after the page regains focus or reconnects. Clear protected values on sign-out or denial.

Use the member session and `POST /api/site/live/studio` to reserve capacity. Generate a new UUID v4 for each intended reservation and save it before sending. This example reserves one place.

```json
{"action":"reserve","requestId":"bf74f010-54e4-4733-8753-481e18c47cd9","quantity":1}
```

A success returns a fresh snapshot. Retry an uncertain result with the same request ID, quantity and account. One reservation can only be released in full, by sending the same body with `action` set to `release`. A repeated release succeeds without crediting capacity twice. A delayed reserve after release returns 409. A 409 with code `unavailable_quantity` means the requested amount was unavailable. Recheck before offering alternatives. A failed attempt that never reserved anything does not create a receipt.

## Recovery

Reservations remain in effect until released. Suspension, account deletion and permission changes do not automatically return capacity. These are persistent reservations with no payment or expiry rule. Save the receipt ID with the related business record.

Agency administrators can inspect outstanding receipts using `GET /api/cms/live?reservations=studio`. The response includes the current version and up to 100 receipts with request ID, quantity and time. Continue with `&after=` and the returned `next` cursor while present. Refresh if the version changes.

After confirming the matching record, use an agency CMS session to send `POST /api/cms/live` with `action` set to `release`, the `key`, exact `requestId` and `quantity`, and the current `version`. Only that receipt is released. The database records the staff ID and release time. Retrying an already released receipt has no effect. This operation cannot restore a charge, cancel an order or send a notification.
