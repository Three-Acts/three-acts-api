# Three Acts Enquiry API

Dependency-free Node.js Vercel Functions. Sends enquiries by email only. No enquiry database, queue, or app-side form logging. The mail provider and receiving mailbox handle the email as part of delivery and hold normal mail records.

1. Enable Cloudflare Email Sending on the studio domain and verify the destination if the plan requires it. Create an account-scoped API token with Email Sending Write only. Set Vercel production `CLOUDFLARE_EMAIL_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN`, `ENQUIRY_FROM_EMAIL` (single bare verified sender address), and `ENQUIRY_TO_EMAIL` (single bare studio inbox address). Alternatively, omit both Cloudflare variables and configure `RESEND_API_KEY` with a Resend-verified sender. Switching providers is an explicit deployment change; the API never falls back automatically after a send failure. Never commit secrets; preview should use distinct credentials/inbox or leave send disabled.
2. Run `npm ci` and `npm test`. Deploy without a framework preset. Assign api.threeacts.dev to the Vercel project and create the DNS-only Cloudflare record reported by Vercel.
3. Set Vercel Firewall abuse protections for POST /api/enquiries: rate-limit per IP if available on your plan, or use an equivalent managed challenge/rate limit. Review limits against expected shared networks. Exact origin, JSON limits and the honeypot are filters, not abuse prevention for non-browser traffic. Sending quotas protect the provider but should not be the first line of defense.
4. Verify its liveness path, browser CORS preflight and a synthetic enquiry through to the actual inbox. Do not confuse accepted API submission with final delivery.

POST /api/enquiries accepts JSON with name, email, company, topics (string array), message, source and page. Use empty string for company and an empty array for topics if omitted by a visitor. The optional website honeypot should be an empty string. In email, only the path is included for page; query and fragment are dropped. Browser access is allowed only for the studio domain and the recipient is fixed server-side.

Send a UUID v4 `Idempotency-Key` header and reuse the same key for an identical retry, particularly if the first send timed out. Only Resend deduplicates identical retries, for 24 hours. Cloudflare's HTTP send API does not document idempotency. To avoid a duplicate, do not auto-retry with Cloudflare after an ambiguous timeout; check the mailbox or use an explicit manual retry. A 201 with `{ok:true,id}` indicates provider acceptance, not confirmed recipient delivery. Failure responses should keep form contents on screen and offer retry or direct contact by email. Fire one consent-gated lead event only after 201 and do not send visitor details, receipt IDs, or form contents to GTM/GA4.


## Shared platform

The shared Three Acts platform lives in [platform/](platform/README.md) and uses its own Vercel project root, runtime and domain. This repository's root continues to serve enquiries.
