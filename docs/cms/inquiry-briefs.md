# Private enquiry briefs

The optional pilot supports one PDF on the built-in `inquiry` form at `/agencies`. A visitor can replace or remove the file before sending. Keep the pilot off for sites requiring more formats, malware scanning, scheduled expiry or file recovery from a Forms export.

## Site setup

1. Apply the site migrations through `20261212113103_inquiry_briefs.sql` before deploying the updated forms API. The migration adds a private column outside the CMS registry. Apply it even on a fresh database created from the registry.
2. Enable Forms on a registered workspace site with signed editor sessions. Use the agency directory or closed editor sign-in (`CMS_AUTH_MODE=env` and `CMS_EDITORS`) and an `AUTH_SECRET` of at least 32 characters. Designate responders through the site's `FORM_RESPONDERS` and check who has administrator access.
3. Set the API site's `INQUIRY_BRIEFS=1` using the [workspace and site prefix](client-workspaces.md). Set `PUBLIC_INQUIRY_BRIEFS=1` in that website’s Web build and rebuild. Leave both unset elsewhere. Disabling intake later preserves authorised access to existing briefs.

## Submission and access

The SDK sends an optional `brief` with the ordinary submission. It contains the original `name` ending in .pdf, `type` of `application/pdf`, byte count `size` up to 524,288 and base64 `data` without a data URL prefix. The API checks the name, size, encoding and PDF start and end markers. Files are untrusted. Handle downloads according to your organisation’s attachment procedures.

Selection stays on the visitor’s device until Send enquiry. The PDF and enquiry share one insert and one attempt key. After a connection failure, send the unchanged request again with the same key. A saved request returns the existing receipt. There is no temporary upload to expire.

Inbox records expose only the PDF name. Source requests the bytes separately by record ID. The API checks current access on every download. Only a site administrator can delete the enquiry, which removes its brief. Forms exports omit the file and name, so importing a backup cannot restore a brief. Manage downloaded copies and database backups under your own retention policy.

## Evaluating the pilot

Compare similar periods before and after enabling it. Count complete briefs on the first enquiry and follow-up messages asking for missing materials. Record totals only. Check an unchanged retry contributes one enquiry.
