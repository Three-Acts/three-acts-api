# Three Acts Source

The MCP server identifies itself as **Three Acts Source** with the ID `three_acts_source`. It uses the same Source session, workspace membership and site permissions as the editor. Keep unrelated MCP connections under their own IDs.

## Sign in

The MCP needs a Source CMS session token in `SOURCE_SESSION_TOKEN`. Get one in the terminal that will start the client. The password is read from a hidden prompt, so it never becomes an argument or part of the shell history. This works in bash and zsh.

```sh
printf 'Source email: '; read -r email
printf 'Source password: '; read -rs password; echo
export SOURCE_SESSION_TOKEN="$(SOURCE_EMAIL="$email" SOURCE_PASSWORD="$password" node -e '
const { SOURCE_EMAIL: email, SOURCE_PASSWORD: password } = process.env;
fetch("https://api.threeacts.dev/api/auth/sign-in", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password, scope: "cms" }) })
  .then(response => response.json()).then(result => {
    if (!result.ok) { console.error(result.error.message); process.exit(1); }
    process.stdout.write(result.data.token);
  });')"
unset password
```

A session lasts 14 days unless the deployment sets `AUTH_TOKEN_TTL_SECONDS`. When tools answer `unauthorized`, run these commands again and restart the client. Treat the token like the password.

## Connect

Use Streamable HTTP at [the production MCP endpoint](https://api.threeacts.dev/api/mcp) with a signed Source CMS session as a bearer token. Each POST authenticates independently. For Codex, supply the session in the client environment and register the URL once.

```sh
codex mcp add three_acts_source --url https://api.threeacts.dev/api/mcp --bearer-token-env-var SOURCE_SESSION_TOKEN
```

Alternatively run the standalone stdio client with Node 24. Set `SOURCE_SESSION_TOKEN` in its secret environment. The stdio client uses the production API by default. Set `SOURCE_API_ORIGIN` only for a trusted HTTPS deployment or a loopback development API at `http://127.0.0.1`. Use one transport per connection.

```sh
npm ci --ignore-scripts --prefix tools/source-mcp
node tools/source-mcp/server.mjs
```

Keep session tokens out of chat, arguments, source control and tool inputs. Use a scoped editor for content work. An agency owner can reach every workspace. Before sending invitations, changing access, deleting data, uploading files or publishing, obtain specific user authorization. The `confirm` input records intent. Server permissions apply independently.

## Workflows

Use immutable workspace keys and site slugs. Use `list_collections` to find writable field keys, settings views and queue counts. Pass `collectionId` for one collection. A new website has no custom collections. Follow the [schema example](../../docs/cms/shared-source.md) to define them. The schema tools need an agency owner or administrator. Client workspace administrators are refused.

1. Read an item using `get_item`. For a partial edit send `update_item` with only changed fields and the exact previous `modifiedAt` under `expectedModifiedAt`. A conflict requires re-reading the item and reviewing the new values. Editorial edits preserve the previous live copy. Data collections, including media and redirects, take effect immediately.
2. Import arrays of field maps. With `match`, updates use a unique field and commit one at a time, at most 200 rows in a call. Check results before retrying a failed batch. When inserting, `downloadImages: true` copies image fields given as `https` addresses into the media library. Use it instead of sending image files as base64. `import_items` and `set_item_status` return each record's id, title, status and `modifiedAt`. Export pages use `nextOffset`. Exports leave out computed and read-only fields where the rows can be imported again. Orders and customers keep every field. Prefer individual timestamp-checked edits when other people are editing.
3. Add page metadata only for paths returned by the website manifest. Page tools edit Source metadata. The website repository owns the routes. Upload public assets as raw base64, without a data URL prefix. Direct storage uses a signed R2 PUT. The bridge accepts up to 4 MiB and direct storage up to 100 MiB. Hosted request limits apply to the entire encoded message. Use stdio for larger direct uploads.
4. Set the status to `queued_to_publish`. Read `review_queue`, inspect the values (page through `items` with `nextOffset`) and pass the exact `reviewed` list from the first page (offset 0), which covers the whole queue, to `publish_site` for the same scope. Later pages have no list, so anything changed while you were reading is refused. If the queue is too large to pass back, review and publish one collection at a time with `collectionId`, queue it in smaller batches, or publish from Source. Then read the queue again. Explicitly select a configured staging or production destination. Staging needs the full site queue. Pass the returned revision to `deploy_site` and poll `get_deployment_status` with the baseline and trigger time. A successful trigger alone does not verify the live build.
5. On shared sites an administrator can read published versions, staging builds included, and restore one item. Restoring a whole website is done in Source. The current schema and references must be compatible. Use the current timestamp for an existing item, or explicit null to recreate a deleted item with a new ID. Review and publish separately. Versions exclude unpublished drafts, binary files and website code.

## Website member and live data setup

Only agency owners and administrators can configure these services on eligible shared sites. Use the site's workspace key and slug. Changes take effect immediately. Review the full change with the user before setting `confirm: true`. Send the latest version as `expectedVersion`, or zero for initial setup. If a write conflicts, read again and review the differences before retrying.

- `read_member_policy` returns website member rules and the permissions each private resource requires. Content and owner IDs stay out of tool results. Pass the full `policy` to `set_member_policy`, including empty arrays and maps. Set `includes` to inherit other roles, `assignable` to allow manual assignment, `signup` for default roles, and `products` and `plans` for billing grants. Removing a role retires its ID. Existing resources are preserved. Use the agency API for changes to private content or ownership.
- `list_live_definitions` shows the current settings and versions without values. `set_live_definition` replaces one whole item, so supply the complete approved JSON value. A null `permission` makes the value public. A null `capacity` disables reservations. The `editable` flag allows workspace operators to update supported values and capacity. Keep secrets out of tool inputs.

## Content format and long values

Rich-text fields take a small Markdown subset: `##` and `###` headings, `- ` and `1. ` lists, `> ` quotes, `**bold**`, `*italic*`, `` `code` `` and `[text](https://… or /path)` links. HTML is not interpreted and shows as text. `#` headings, tables and images are not supported. The parser is `src/contracts/cms/rich-text.ts`.

`list_items` returns 10 records by default. In it and in `review_queue`, a value over 500 characters moves from `values` to `shortenedValues` as a marked preview. Read `get_item`, or set `includeValues`, for the stored text. Writes that contain the preview marker are refused. `export_items` is always full.

`delete_item` is refused while other records use the item, and names them. Set `deleteReferenced` only when the user accepts that records naming it by slug, such as articles by an author, will point at nothing. Links made with reference fields are refused even then, so change those first.

## Tool directory

| Area | Tools |
| --- | --- |
| Workspaces | `list_workspaces`, `get_workspace`, `create_workspace`, `update_workspace`, `delete_workspace` |
| Projects | `list_projects`, `create_project`, `rename_project`, `get_project_sharing` |
| Websites | `list_sites`, `check_site_availability`, `create_site`, `retry_site_setup`, `delete_site`, `get_site_features`, `set_site_features` |
| Schemas | `read_site_schema`, `update_site_schema`, `delete_collection`, `delete_field` |
| Website member policy | `read_member_policy`, `set_member_policy` |
| Live data | `list_live_definitions`, `set_live_definition` |
| Items | `list_collections`, `list_items`, `get_item`, `create_item`, `update_item`, `delete_item`, `import_items`, `export_items`, `set_item_status` |
| Pages and SEO | `list_pages`, `create_page`, `update_page`, `delete_page`, `get_site_settings`, `create_site_settings`, `update_site_settings` |
| Media | `list_assets`, `upload_asset`, `update_asset`, `replace_asset`, `delete_asset` |
| Publication history | `list_versions`, `get_version`, `restore_item_version` |
| Publishing | `get_publishing`, `review_queue`, `publish_site`, `prepare_deployment`, `deploy_site`, `get_deployment_status` |
| Domains | `add_domain`, `verify_domain`, `set_primary_domain`, `reconcile_domain`, `remove_domain` |
| Workspace access | `list_members`, `invite_editor`, `invite_workspace_member`, `restrict_editor`, `grant_workspace_access`, `set_member_role`, `remove_member` |
| Agency team | `list_team`, `invite_teammate`, `update_teammate`, `remove_teammate`, `resend_invitation`, `revoke_invitation` |
| Auth-enabled website accounts | `list_site_users`, `get_site_user`, `manage_site_user`, `delete_site_user`, `import_site_users`, `invite_site_users` |

Use `invite_editor` for restricted access. `invite_workspace_member` grants the entire workspace. Invitation tools omit secret acceptance links. If delivery returns `link`, copy it in Source. Shared editorial sites support Source members. Customer account tools require a dedicated auth-enabled site.

## Verification

Run `npm --prefix tools/source-mcp test` for the tool contracts. Install root dependencies and put PostgreSQL utilities on PATH before running `bash integration/shared-source.sh`. It starts a disposable local database and drives both MCP transports through the real API. Storage and external hosting are simulated.

## Creating a managed website

An agency administrator checks the desired site slug with `check_site_availability`. Keep the display name unchanged if the slug needs a suffix. Tell the user the repository owner and visibility before creating it. With authorization, call `create_site` with the workspace, site slug, name, optional projectKey, exact visibility and confirm set to true. This copies the organization's template into a new repository and connects two Vercel projects. Never pass provider keys.

Check the returned site's hosting state. If interrupted, refresh `list_sites` before attempting a write. Use `retry_site_setup` on a failed setup. Ready means the links and initial builds were submitted. Check build status separately. The repository field identifies the working copy to clone. Keep credentials out of the website. Configure the empty schema, add media and content, push code to main, then review the queue. Stage and deploy the same revision. Poll the returned deployment ID with the revision until verified. Staging is a shareable URL. Publishing to production needs a verified primary domain and separate authorization.
