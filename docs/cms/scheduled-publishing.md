# Scheduled publishing

A scheduled publication reserves the reviewed saved versions for one destination. The server runs the job without an open Source tab. The selected time starts publication. The website still needs time to build and propagate.

## Enable the worker

1. Configure [verified publishing](verified-publishing.md) and the chosen Vercel destinations. Apply `20261218091000_selected_publication.sql`, then `20261218095000_publication_schedules.sql`, after the earlier migrations in each registered site database. Deploy the matching API and Source versions.
2. Set `CRON_SECRET` on the API to a unique random secret of 32–512 printable, non-space ASCII characters. For example, generate a value with `openssl rand -hex 32`. Keep it in the API and the scheduling service only. The [payment check](../payment-recovery.md#schedule-the-check) uses the same secret.
3. Configure a trusted scheduler to call `GET /api/cron/publish` on the production API over HTTPS every minute. Send `Authorization: Bearer <CRON_SECRET>` from secret storage. Do not include a workspace or site header. The worker reads the current registry and visits each site's dedicated database.
4. Check for a successful response with the expected `data.sites` count. Alert on missed runs or errors. The worker records a heartbeat in each site database. If the credential is missing or the last heartbeat is over five minutes old, new schedules are refused. Existing jobs remain pending during outages and are picked up on the next successful run.

On [Vercel Pro or Enterprise](https://vercel.com/docs/cron-jobs/usage-and-pricing), one way to set up step 3 is to add this top-level property to the API's `vercel.json` alongside the existing routes and redeploy. [Vercel supplies the bearer credential](https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs) from the API deployment. Hobby restricts cron frequency to daily, so use an external minute scheduler with the unmodified configuration there.

```json
"crons": [{ "path": "/api/cron/publish", "schedule": "* * * * *" }]
```

A shop needs the [payment check](../payment-recovery.md#schedule-the-check) in the same list.

## Operation and recovery

- In Source, schedule a selection for a single staging or production destination. The browser converts the local time to UTC. A site can have up to 250 pending jobs per destination. A selection can include up to 3,000 saved drafts and queued records, subject to existing staging limits.
- The API stores item IDs, modification timestamps, display names and a destination fingerprint. It stores the editor's identity to recheck access, never the session token. Changes to the reviewed versions, branch or destination, invalid dependencies or lost access stop the job. Later edits require fresh review. Cancel an old schedule before replacing it.
- A matching scheduled version cannot be promoted early by either a site-wide or selected publish to that destination. Other records remain available to publish. Production changes the saved record's status and timestamp, so staging that same version later would fail the freshness check. Schedule staging first.
- Each tick can claim one due job per destination. Further jobs wait until that destination's previous build has been checked. A delayed run still checks the current editor, selection and destination. An interrupted claim is marked failed after 10 minutes. Deployment verification times out after 30 minutes. A failed or uncertain promotion is never retried automatically. When an item fails the publishing checks, the message names the item and field. A check on the release as a whole, such as a repeated address, reports its own message.
- A password reset does not cancel schedules. After a suspected break-in, review the pending ones and cancel any you don’t recognise.
- If the API promoted content but the build failed, confirm the live site and deployment history first. Use **Rebuild site** to publish the current snapshot without promoting other queued items. A new publication may supersede an outstanding build, preventing verification of its exact revision.

## API

The authenticated site-scoped route `GET /api/cms/schedules` returns `{ schedules }` in the normal API envelope. It lists pending and in-progress jobs plus up to 25 recent outcomes. A job includes its ID, title, destination, timestamps, status, total item count, first reviewed record and optional failure message. Status values are `scheduled`, `running`, `deploying`, `published`, `failed` and `cancelled`.

Open `GET /api/cms/schedules?id=<schedule-id>` to inspect all reviewed versions in order. The `items` array contains each record’s `collectionId`, `id`, `modifiedAt`, `title` and `collectionLabel` captured at scheduling time. Titles are limited to 120 characters and the selection metadata to 3 MiB. These details are available only to editors of that site.

Use `POST /api/cms/schedules` with `{ target, version, scheduledAt, reviewed }` to create a job. Send the target's current environment version, `scheduledAt` as a future UTC ISO timestamp with milliseconds and `reviewed` as the exact array of `{ collectionId, id, modifiedAt }` entries. To cancel a pending job, post `{ cancel: id }` instead. Both operations return the updated list.
