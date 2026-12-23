# Deployment compatibility

The API deploys from the repository root on Node.js 24. The Vercel configuration routes nested API paths to `api/index.ts` and sets the request path from the matched public path. The local development server uses the same dispatcher. The payment notice route receives the raw request bytes, because its signature covers them. [Vercel route path transforms](https://vercel.com/docs/project-configuration/vercel-json#transform-examples)

| Public path | Behavior |
| --- | --- |
| `POST /api/enquiries` | Preserves the existing legacy JSON and CORS contract. Provider selection and recipient settings stay on the server. |
| `GET /api/health` on `api.threeacts.dev` | Preserves the legacy `{"ok":true}` response and `Cache-Control: no-store`. Other methods return 405 with `Allow: GET`. |
| `GET /api/health` on platform origins | Preserves the platform liveness envelope with service, status and timestamp. |
| `GET /api/platform-health` | Platform liveness on all configured origins. |

## Database updates

Shared websites' database files run automatically before a release. This needs the `SUPABASE_DB_URL` Actions secret and the **Database updates** Deployment Check in Vercel. Without the check, the new API can go live before its database is ready. [Set up once](cms/database-updates.md#set-up-once).

## Legacy enquiry hosts

A deployment that has other existing legacy enquiry aliases can list their exact hostnames in `ENQUIRY_LEGACY_HEALTH_HOSTS`. This affects only liveness formatting. Hostnames and website identifiers confer no permission.

To prepare a hosted release, record the existing custom domains and platform origins, retain existing enquiry variables, and check current Vercel root, runtime, credentials, storage and publishing settings. Preview the root deployment. Verify nested API routes, health on the existing enquiry hostname, browser preflight, published data, staff authorization and a synthetic enquiry against a separate test inbox. Confirm live provider and data access separately before changing production aliases. Retain a previous deployment and an unchanged database recovery point. [Enquiry setup](enquiries.md) · [Workspace setup](cms/client-workspaces.md)
