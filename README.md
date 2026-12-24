# Three Acts API

One Node.js API serves Three Acts Source and registered websites. It owns tenant resolution, authorization, editorial and operational storage, publishing and provider integrations. Source uses the management API. Websites use the Three Acts SDK.

[Three Acts Source MCP tools and connection guide](tools/source-mcp/README.md) · [Shared website storage](docs/cms/shared-source.md) · [Website members, live values and activity](docs/client-workflows.md)

## Develop

Use Node.js 24 and npm 11. Install and start from the repository root.

```sh
npm ci
cp .env.example .env
npm run dev
```

The local API listens on port 5175 by default. The configuration example covers local development and Supabase, R2, publishing, and provider settings. [Workspace setup](docs/cms/client-workspaces.md) · [Schema migrations](schema/README.md) · [Automatic database updates](docs/cms/database-updates.md)

```sh
npm run typecheck
npm run lint
npm test -- --test-concurrency=2
npm run build
```

[Cross-repository integration checks](integration/README.md)

## Code boundaries

| Path | Responsibility |
| --- | --- |
| `api/index.ts` | Hosted API entry |
| `src/http/dispatch.ts` | Single route dispatcher for Vercel and the local server |
| `src/routes` | HTTP inputs, responses and permission entry points |
| `src/services` | Shared business logic, persistence and provider adapters |
| `src/domains` | Internal domain definitions, schema registry, validation rules and fixtures |
| `src/contracts` | Pure wire types and codecs consumed by the official SDK release |
| `schema` | Versioned PostgreSQL migrations and schema checks |

Local and hosted requests go through the same dispatcher. The Vercel route configuration forwards the API paths to one function, preserving the requested path. The existing enquiry endpoint uses that dispatcher and keeps its payload, CORS and response contract. [HTTP contract](docs/http-contract.md) · [Enquiries](docs/enquiries.md) · [Deployment compatibility](docs/deployment.md)
