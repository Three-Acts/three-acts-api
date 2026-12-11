# Three Acts platform API

One API serves Three Acts Source and registered websites. It owns tenant resolution, permissions, editorial and operational storage, publishing and shared provider integrations. Source calls the management API. Websites use the SDK for published content and runtime requests.

The shared app lives at `platform/apps/api`. The repository-root enquiry app retains its own runtime, endpoints and deployment. For the API contract and rollout settings, see [HTTP contract](docs/http-contract.md).

## Develop

From `platform/`, use Node.js 24 and npm 11.

```sh
npm ci
cp apps/api/.env.example apps/api/.env
npm run dev
```

The local API listens on port 5175 by default. The configuration examples cover the local file store, the persistent agency store, scoped databases, R2 and publishing. See [client workspaces and website delivery](docs/cms/client-workspaces.md) and the [schema workflow](apps/api/schema/README.md).

```sh
npm run typecheck
npm run lint
npm test
npm run build
```

## Source authoring package

Run `node scripts/pack-authoring.mjs /path/to/output` after `npm ci` in `platform/`. The build packages the API-owned collection registry, authoring contracts and mock fixtures used by Source. The content preview entry serves only development fixtures and resolves in Node.js. Source uses its pinned copy of the artifact. Source and Web install the official SDK archive alongside the authoring artifact. The API installs a separate archive containing only the shared wire contracts and codecs. To rebuild it from the same SDK release, run `node scripts/pack-contracts.mjs /path/to/sdk.tgz vendor` from `platform/` and refresh the npm lockfile.

## Deploy

Give the shared API its own Vercel project with Node.js 24 and root directory `platform/apps/api`. Include files outside the root directory so the project can read the enclosing npm workspace and its pinned package. Keep the repository-root enquiry project configured for Node.js 22.

Use the [platform migration runbook](https://github.com/Three-Acts/three-acts-source/blob/main/docs/platform/migration.md) for staging, data reconciliation and rollback. [Vercel monorepo setup](https://vercel.com/docs/monorepos)
