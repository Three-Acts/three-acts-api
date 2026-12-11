# Cross-repository verification

These tests run on Node 24 from the API repository's `platform` directory. They use the real API HTTP development server, Source's installed SDK and REST backend, and a temporary copy of the Web template. Keep the API, Source, and Web candidate checkouts on compatible revisions.

## Run

Install dependencies with `npm ci` in the root of the Source checkout and in the API checkout's `platform` directory. By default the tests look for `three-acts-source` and `three-acts-web` alongside `three-acts-api`.

```sh
cd three-acts-api/platform
node --import tsx --test integration/platform.test.mjs integration/static-site.test.mjs
```

For a different checkout layout, set `THREE_ACTS_SOURCE_PATH` and `THREE_ACTS_WEB_CHECKOUT` to the respective directories. The static site test runs `npm ci` against its own temporary copy of Web, so the usual npm registry access or a populated npm cache is required.

Run `bash integration/postgres.sh` from the same directory with `initdb`, `pg_ctl`, and `psql` on your path. This adds a disposable local PostgreSQL verification of per-site schema generation, migration order, grant boundaries, and publication of draft and live snapshots.

## What the checks exercise

- Organisation roles and explicit project creation with two websites under one project.
- Separate website publications, draft visibility, and explicit access to a project's shared published collection.
- Discovery and publication of a site-specific editorial schema through Source and a published-content read through the SDK.
- Source publishing through the REST backend, a scoped deploy hook, and status polling against a local Vercel-compatible fixture.
- Scoped form handling and feature restrictions for a marketing website.
- Shopper registration, authentication, private order reads, API-priced quotes, mock payment checkout and stock updates.
- Selection of the non-main website during an Astro build, the sitemap and HTML output, removal of commerce and account routes, and serving the built page while the API is stopped.

The tests use loopback ports, temporary file-backed data, local deploy responses and the mock payment provider. They exercise the interfaces and tenant boundaries without connecting to live deployments, payment processors, databases, email or media accounts.
