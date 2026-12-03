# Three Acts Enquiry API

Node.js Vercel Functions and Neon Postgres. Keep this repo private. Website origin: https://www.threeacts.dev (and redirect apex).

1. Create a dedicated Postgres database; apply schema.sql as a migration using an administrator. Give the app role only SELECT/INSERT on enquiries and SELECT/INSERT/UPDATE/DELETE on enquiry_rate_limits. Set pooled DATABASE_URL on Vercel. Keep preview credentials separate from production.
2. Generate a random secret of at least 32 characters (for example openssl rand -hex 32), then set RATE_LIMIT_SECRET as a production secret. Do not commit it.
3. Use npm ci if the lockfile is committed, then npm test, then deploy from GitHub as a Vercel project (no framework).
4. Assign api.threeacts.dev to that project, then create the DNS-only Cloudflare record exactly as instructed by Vercel. GET /api/health is liveness, not a database readiness test. Smoke-test POST and inspect the matching ID in the database; remove that test row after verification.

POST /api/enquiries requires JSON with exactly name, email, company, topics (a string array), message, source and page. Optional fields company and topics are represented by an empty string and an empty array. Page may be an absolute site URL or a relative path. Only the pathname is stored. Pass a client-generated UUID v4 as Idempotency-Key; reuse it on retry of the same data. The response is 201 for a new committed record, or 200 for an already committed matching record. Conflicts return 409. No 2xx submission response indicates email delivery; no provider is configured. Never forward name, email, company, message, or ID to GTM or GA4. Website should fire its consent-gated lead event once per successful user submission even if it retries.

Rate limiter allows five valid submission attempts per 15-minute bucket and Vercel-derived IP. HMAC includes the bucket and no raw IP is persisted; bucket rows now older than the previous window are cleaned during subsequent validated requests. CORS is not authentication. Add a Vercel firewall and/or Turnstile if public abuse warrants it. Keep access to enquiry records restricted and establish a data retention policy before accepting real submissions. Configure an approved email provider separately if notifications are desired.

