# Client workspaces and website delivery

Create each website with **Use this template** on the standalone [Three Acts Web template](https://github.com/Three-Acts/three-acts-web). A client workspace groups that client's websites, such as a main site and a campaign landing page. Each site has its own content, data, and deployment. Workspace membership gives an editor access to the sites in that workspace.

## Shared editorial sites

[Shared Source](shared-source.md) uses one Supabase project for the directory and all editorial sites. With `SOURCE_SHARED_CMS=1`, skip the dedicated database setup below. Administrators can create sites and limit editor access without adding deployment variables. Agency owners and administrators also change custom collection definitions.

## Configure the API and CMS in dedicated mode

1. Create a Supabase project for each site in the target environment. Apply the SQL files in `schema/migrations` in filename order. Keep the service-role credentials in the API deployment's environment. See the [schema setup](../../schema/README.md).
2. Set `CMS_WORKSPACES` on the API to a JSON array. Use lowercase slugs of up to 48 characters with letters, digits, and single hyphens. Each configured workspace lists its editor emails and a `sites` array. Use slug `main` for a main website. An empty sites array lets you prepare a workspace before adding a site. The optional `siteUrl` is the site's public HTTPS origin. Set `previewImageUrl` to a public HTTPS screenshot URL for the card. Both URLs accept loopback HTTP in local development.

   ```dotenv
   CMS_WORKSPACES='[{"slug":"example-client","name":"Example Client","members":["editor@example.com"],"sites":[{"slug":"main","name":"Main Website","siteUrl":"https://www.example.com"},{"slug":"launch","name":"Launch Landing Page","siteUrl":"https://launch.example.com","previewImageUrl":"https://media.example.com/example-client/sites/launch/site-preview.jpg"}]}]'
   WORKSPACE_EXAMPLE_CLIENT_SUPABASE_URL=https://main-project-ref.supabase.co
   WORKSPACE_EXAMPLE_CLIENT_SUPABASE_SERVICE_ROLE_KEY=
   WORKSPACE_EXAMPLE_CLIENT_VERCEL_DEPLOY_HOOK_URL=
   WORKSPACE_EXAMPLE_CLIENT_VERCEL_PROJECT_ID=
   WORKSPACE_EXAMPLE_CLIENT_VERCEL_TOKEN=
   WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_SUPABASE_URL=https://launch-project-ref.supabase.co
   WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_SUPABASE_SERVICE_ROLE_KEY=
   WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_VERCEL_DEPLOY_HOOK_URL=
   WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_VERCEL_PROJECT_ID=
   WORKSPACE_EXAMPLE_CLIENT__SITE_LAUNCH_VERCEL_TOKEN=
   ```

   For a deployment dashboard, paste the JSON without its shell quotes. The main site uses `WORKSPACE_<WORKSPACE>_` or the original unprefixed variables for the reserved `default` workspace. Additional sites use `WORKSPACE_<WORKSPACE>__SITE_<SITE>_` with two underscores before `SITE`. Uppercase both slugs and replace hyphens with underscores. The deploy hook and project ID must identify the selected site. Optional `VERCEL_TEAM_ID` and `VERCEL_API_BASE` follow the same prefixes.
3. Set `AUTH_SECRET` and `CMS_EDITORS` in the API environment. `CMS_EDITORS` holds comma-separated `email:password` credentials. List each email only in the client workspaces that person should access. The same membership check protects the directory, CMS editing, uploads, and publishing. To manage people from the CMS instead, turn on the agency store (below).
4. Set `VITE_CMS_BACKEND=rest` and `API_ORIGIN` on the CMS. Open a client workspace from the dashboard, then select a site. Direct links such as `/workspaces/example-client/launch` require membership in that workspace.

For local editing, the API can store records as files without Supabase. The main site keeps its original workspace data directory. An additional site starts empty under that workspace's `sites/<site-slug>` subdirectory. The main site in the reserved `default` workspace retains the local seed. Workspace-mode uploads need R2 credentials.

## People, roles and the agency store

With the agency store on, the CMS manages people and workspaces itself. Agency owners and admins create workspaces and sites, invite people and change roles from the dashboard. `CMS_WORKSPACES` and `CMS_EDITORS` become the import source for the first start and are ignored afterwards.

### Roles

| Who | Can |
| --- | --- |
| Agency **Owner** (one) | Everything an admin can, plus transfer ownership to an admin. |
| Agency **Admin** | Create, rename and delete workspaces. Duplicate sites. Invite teammates, change their roles and workspace access, remove them. Edit agency settings. Acts as an admin in every workspace. |
| Agency **Editor** | Opens only the workspaces ticked for them on Team. Sees Team and Settings read-only. |
| Workspace **Admin** | Adds, renames, archives and restores sites, edits the workspace name, address and logo, changes members' roles and removes members. Invites people when they're on the team, or when **Clients can invite people** is on. |
| Workspace **Editor** | Edits and publishes the workspace's sites. Sees its members. |

There is no viewer role. Every workspace that has admin members keeps at least one; nobody can remove or demote the last one. Only agency owners and admins delete workspaces. The API checks every rule against the stored document, never the role in a session token.

### Turn it on

- **Hosted:** create a Supabase project for the agency (not a client site's database), run `schema/agency/agency-documents.sql`, and set `AGENCY_SUPABASE_URL` and `AGENCY_SUPABASE_SERVICE_ROLE_KEY`. Hosted deployments refuse the file and memory stores.
- **Local:** `AGENCY_STORE=file` keeps the agency at `<CMS_DATA_DIR>/_agency/agency.json`. `AGENCY_STORE=memory` forgets it on restart.

On the first start with an empty store, the API imports:

- `CMS_WORKSPACES` as workspaces, sites and members (members become workspace editors), or, when it's unset, the single existing site as workspace `default` with every `CMS_EDITORS` email as an editor.
- `CMS_EDITORS` passwords, hashed.
- `CMS_OWNER_EMAIL` as the owner. Hosted, the owner also needs a `CMS_EDITORS` password, or the API answers `503 agency_unconfigured`. A local file or memory store falls back to the first editor; a Supabase store always needs `CMS_OWNER_EMAIL`, even from a laptop.
- `CMS_AGENCY_NAME`, optional, as the agency's name.

Remove the plaintext `CMS_EDITORS` passwords once the import has run. Sessions signed before the agency store sign out once; people sign in again with the same password.

### Dashboard pages

| Address | Who sees it | What it does |
| --- | --- | --- |
| `/workspaces` | Everyone signed in | The workspaces you can open, as a grid or list. |
| `/workspaces/<address>` | The workspace's members and agency owners and admins | The workspace's projects and sites. Admins can create, rename and delete projects and move sites between them. Deleting a project keeps its sites. People who can invite get an **Invite** button. |
| `/workspaces/<address>/members` | The same people | Client members first, then agency people, with pending invitations. Workspace admins change roles, remove people, and resend, copy or revoke invitations; a workspace keeps at least one admin. Editors see the list without actions or invitations. |
| `/workspaces/<address>/settings` | The same people | The workspace's name, address and logo, then **Delete workspace** for agency owners and admins. Workspace admins save changes; a new address asks first because saved links stop working. Editors see the settings read-only. Leaving with unsaved changes asks first. |
| `/team` | Agency owners, admins and editors | Teammates and pending team invitations. Owners and admins invite people, change roles and workspace access, remove people, and resend, copy or revoke invitations. Editors see the list without actions or invitations. |
| `/settings` | Agency owners, admins and editors | Agency name, reply-to email, team email domains, **Clients can invite people**, and the owner. Owners and admins save changes; the owner can transfer ownership to an admin. Editors see the settings read-only. Leaving with unsaved changes asks first. |
| `/invitations#<token>` | Anyone with the link | Accepts an invitation, signed in or not, then opens `/workspaces` signed in as the invited person. |

Client people who open `/team` or `/settings` land on `/workspaces` with a notice. The CMS's `vercel.ts` rewrites these addresses to the app.

A workspace's Members and Settings pages sit beside its sites, so no site can use the address `members` or `settings` (`address_reserved`).

### Workspace keys and addresses

A workspace's **key** is fixed when it's created: environment prefixes (`WORKSPACE_<KEY>_…`), R2 prefixes, local data directories, the `X-Workspace` header, shop sessions and the website's `PUBLIC_WORKSPACE` all use it. Its **address** (`/workspaces/<address>` in the CMS) starts equal to the key and admins can change it without touching any of those. A key or address in use, or the key of a deleted workspace, can't be taken again, and `default` is reserved.

A logo uploads as soon as it's chosen, apart from **Save**: `POST /api/cms/agency/workspaces/<key>/logo` with `{ contentType, data }` (base64). It must be a square PNG or SVG at least 128 px wide and under 1 MB; SVGs with scripts, event handlers, `foreignObject` or DTD entity and attribute declarations are refused (`logo_rejected`). Logos are stored outside any site, at `_agency/logos/<key>-<random>.<ext>` in R2 or local file storage; Supabase storage can't hold them yet (`logo_storage_unavailable`). Replaced logo files stay in storage. Mock mode keeps the logo in the tab.

Deleting a workspace removes it from the CMS and from everyone's access. Its websites stop receiving content, form submissions and orders through this API. Their databases, media and deployments stay with the hosting provider.

Archiving a site stops the same things for one site, but keeps its content, settings, access and hosting binding. A workspace admin can restore it later. Its address stays reserved. Members keep a grant for an archived site only while it stays selected in their access; clearing it is permanent. If its project was deleted in the meantime, the site returns on its own. Sites removed before archiving existed can't be restored, and their addresses stay reserved. A shop can be archived while it sells: payments already under way still finish, and you can restore it later. Before you delete a workspace, archive its shops, wait a minute and let open payments finish. See [archive or delete a site](../finance.md#archive-or-delete-a-site).

Duplicating a site creates a new, empty one with the same collections, features, forms and configuration in the same project. Content, media, addresses and payment keys aren't copied. The copy takes no payments until its own website has a provider.

### Invitations

Invitations last 14 days and work once. The link is `<CMS_ORIGIN>/invitations#<token>`; resending replaces it. Someone new chooses a name and password. Someone who already has a password enters it instead, so the person who sent an invitation can't take over an existing account with its link. Team invitations must match **Team email domains** when that setting has domains. Clients can't invite addresses at those domains into their workspace; agency people join through the team.

An invitation only works while the person who sent it may still invite people there. If they're removed, demoted, or clients lose **Clients can invite people**, their pending links stop working; another admin can resend one to stand behind it. Each team and each workspace holds at most 100 pending invitations.

Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM` (an address on a domain verified with Resend) and `CMS_ORIGIN` to email invitations. Replies go to the agency's reply-to address. Without a provider, the CMS shows the link to copy, and local development also logs it. A new invitation that can't be sent, because the email failed or email or `CMS_ORIGIN` isn't set up, is withdrawn, so nobody waits for an email that never left and trying again works.

A site can send its own emails, such as form replies and account links, from its own address. See [site settings](../site-settings.md#email). Invitations and editor emails always use the agency sender.

Existing editors can choose **Forgot password?** from sign-in or their invitation. The agency uses the same email settings to send a single-use link to `<CMS_ORIGIN>/editor-password` with a fragment token that expires in an hour. Keep the original tab open. After resetting, sign in there or enter the new password to accept a still-valid invitation. Resetting ends earlier editor sessions and grants no access by itself. It does not cancel [scheduled publications](scheduled-publishing.md), so after a suspected break-in, review the pending ones. If delivery is unavailable, ask the agency administrator to check mail configuration. Credentials managed through `CMS_EDITORS` without the agency store require administrator assistance.

### Mock mode

`VITE_CMS_BACKEND=mock` runs the dashboard against a sample agency in memory. Sign in with any password as a sample person: `cameron@studio.example` (owner), `ama@studio.example` (admin), `sofia@studio.example` or `tom@studio.example` (agency editors), `hannah@cedarhouse.example` (Cedar House admin), or `daniel@cedarhouse.example` or `lena@cedarhouse.example` (Cedar House editors). Changes last for the browser tab. Every site opens the same mock content.

To see how a failure looks, set `three-acts:mock-fail` in the tab's session storage to a comma-separated list of agency client methods. Each listed method fails like a dropped connection until you remove it:

```js
sessionStorage.setItem("three-acts:mock-fail", "workspaces,createWorkspace");
// Also: members, inviteMember, changeMemberRole, removeMember, updateWorkspace, uploadWorkspaceLogo
```

Mock invitations report that they were emailed. Set `three-acts:mock-delivery` to `link` to see the copy-a-link flow instead. To accept an invitation, open one of the sample links: `/invitations#inv-priya.sample-priya` (a team invitation) or `/invitations#inv-marco.sample-marco` (a Cedar House invitation).

Remove `three-acts:mock-agency` from session storage to start again from the sample.

## Configure Cloudflare media delivery

1. Create an R2 bucket for website assets and attach a dedicated HTTPS media hostname that receives no app session cookies. Every uploaded object on that hostname is publicly readable by URL, including assets attached to drafts. Use this bucket for files intended for public delivery. See [Cloudflare's public bucket setup](https://developers.cloudflare.com/r2/buckets/public-buckets/).
2. Create an R2 **Object Read & Write** API token scoped to that bucket. Configure `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_PUBLIC_ORIGIN` on the API. Set `R2_PUBLIC_ORIGIN` to the media hostname, for example `https://media.example.com`. See [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/).
3. Add an R2 CORS policy that allows the CMS browser origin to `PUT` with the signed request headers. Include the actual CMS origin used by editors and add a local origin to the development bucket for browser testing. See [R2 CORS for presigned URLs](https://developers.cloudflare.com/r2/buckets/cors/#use-cors-with-a-presigned-url).

   ```json
   [
     {
       "AllowedOrigins": ["https://cms.example.com"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["Cache-Control", "Content-Disposition", "Content-Type", "If-None-Match"]
     }
   ]
   ```

The API checks workspace membership and signs a PUT URL for the selected site. The URL expires after 10 minutes. The CMS sends the file directly to R2, up to 100 MiB per upload. Main site assets use `<workspace-key>/`. Additional sites use `<workspace-key>/sites/<site-slug>/`. The website renders URLs for its own site. The API keeps the bucket credentials.

## Connect the website

For the main site created from the template, set these variables alongside its public site origin. See the template's `.env.example` for the complete configuration.

```dotenv
CONTENT_SOURCE=api
API_ORIGIN=https://api.example.com
PUBLIC_WORKSPACE=example-client  # the workspace key
PUBLIC_SITE=main
PUBLIC_MEDIA_ORIGIN=https://media.example.com
```

The CMS sends both `X-Workspace` and `X-Site`. API requests with `X-Workspace` alone select the main site, preserving existing website integrations. Set `PUBLIC_SITE` to the additional site slug. The SDK sends it as `X-Site` on build-time content and redirect requests and on browser requests for forms, the shop, and shopper accounts. Shopper accounts and sessions belong to one site.

On a deployed site, shoppers with previous guest orders need to verify ownership before their history can be linked to an account. Public sign-up cannot claim an existing customer record by email alone.

### Publishing destinations

For each site, apply migration `20261212095000_staging_content.sql` after the earlier migrations. Use the workspace and site prefixes described above for all API settings. Configure either environment or both. Each uses its own Vercel project and the production branch of that project.

- **Staging** uses `VERCEL_STAGING_PROJECT_ID` and a unique random `STAGING_CONTENT_SECRET` of at least 32 printable non-space characters. On this Web project set `CONTENT_SOURCE=staging`, the matching server-only secret, `API_ORIGIN`, `PUBLIC_WORKSPACE`, `PUBLIC_SITE` and the staging address in `VITE_SITE_URL`. Publish once to create the reviewed snapshot. Keep real payment and form integrations off staging. Arrange appropriate access for marker verification when using deployment protection.
- **Production** uses `VERCEL_PROJECT_ID`. Use `CONTENT_SOURCE=api` on the website. A verified, directly serving project alias works even without a custom domain. Both projects can have custom domains.
- **Provider access** requires a site-scoped `VERCEL_TOKEN` with access to the configured projects and an optional `VERCEL_TEAM_ID`. Link each project to its GitHub repository in Vercel. Set `PUBLISH_GITHUB_TOKEN` with [read access to repository contents](https://docs.github.com/en/rest/branches/branches#list-branches) to list private branches. Public repositories also work anonymously within GitHub rate limits. Keep all credentials in the API.
- **Branch changes** update the selected project using the [operation used by Vercel’s Terraform provider](https://github.com/vercel/terraform-provider-vercel/blob/main/client/project.go). Source reads the branch back before confirming. Only allow trusted code on branches selected for a project, since those builds receive its environment variables. GitHub builds use the [deployment API](https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment) with the current ref. Projects without GitHub can use a matching `VERCEL_DEPLOY_HOOK_URL` or `VERCEL_STAGING_DEPLOY_HOOK_URL` instead.
- **Domains** are managed from Settings → Publishing. Source displays the project's recommended A or CNAME and any ownership TXT records. Set those at your DNS provider and recheck. The first valid serving custom domain takes precedence over the generated alias unless redirects point to the alias. Changing the primary uses Vercel redirects. Branch-specific and custom-environment domains are excluded. Review any site-specific canonical URL, OAuth callback and origin settings separately after a change.

Staging combines live content with the saved queue, leaving unpublished drafts and live records alone. Production promotes the reviewed queue and rebuilds from live snapshots. If both are selected, Source waits for the staged revision before requesting production. If the queue changes meanwhile, review it again. The two builds are separate operations. A failed production rebuild leaves its previous static pages in place, while the public content API has the promoted records. Retry that destination to rebuild from them.

## Move an existing site

1. Keep the existing site's configuration and database under `main` in its current workspace. A workspace with the older flat site configuration is treated as having one main site. Apply pending migrations and keep a mapping of existing media URLs for rollback.
2. Upload public assets from the old site's Git checkout, local uploads, or Supabase Storage to R2. Update CMS image, gallery, video, file, and link fields, plus media embedded in rich text and site metadata. Use the new CDN URLs in branding and site settings. Queue and publish the updated records so the new URLs reach the live snapshots.
3. Build a preview of the standalone repo against the target workspace. Check a published page with media, a draft change, a form submission, and the deployment status. Confirm media requests go to the configured Cloudflare hostname. Switch the existing site to the new repo once the preview passes.

An API deployment with `CMS_WORKSPACES` unset uses the original single-site mode. Prepare client builds to send `X-Workspace` before enabling workspace mode on an API shared with existing sites. Old requests that omit the workspace header will fail on scoped routes after activation.

### Dedicated website buckets

Set `R2_SITE_DOMAIN` to the Cloudflare zone name, `R2_SITE_ZONE_ID` to its ID and
`R2_UPLOAD_ORIGIN` to the Source editor HTTPS origin. Store the Cloudflare R2
Admin Read & Write token and its ID as `R2_SITE_TOKEN` and `R2_SITE_TOKEN_ID`
on the API only. This token has account-wide R2 permissions. Keep the original
bucket and credentials for agency uploads and legacy URLs. Never enable
public access on the private editor storage bucket.

Managed sites configure the same dedicated public origin for both deployments.
The first upload also checks setup. The bucket uses the globally reserved site slug. Names shorter than three
characters receive a `-site` suffix. An existing R2 bucket makes a proposed
name unavailable. Source suggests the next free name without changing
the display name. Legacy sites without a global reservation include the
workspace key to prevent collisions. Each site uses its own HTTPS hostname.

Library files use `media/cover_<uuid>.webp`, direct CMS image fields use
`cms-images/cover-<uuid>.webp`, and PDFs and videos go to `pdf/` and
`videos/`. The four empty folder markers are created with the bucket. The UUID identifies an upload, so replacing a file produces
a new immutable URL. A setup failure blocks uploads and can be retried.

Before enabling this on an existing site, copy the verified objects with
`siteFileKey`, preserve content type and cache headers, check the custom hostname
and update both deployments' `PUBLIC_MEDIA_ORIGIN` and Source file references
together. Keep old addresses accessible for existing releases and rollbacks.
Never move private files or agency logos into website buckets.

Replace an image in Assets and review the queued change. Staging captures
the reviewed references independently. Production publishes the approved
versions to the site's read-only batch lookup at `POST /api/site/media`.
The lookup returns only matches for requested keys. It never lists the library.
