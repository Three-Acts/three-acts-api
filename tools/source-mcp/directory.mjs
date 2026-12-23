import { z } from "zod";
import { cms, confirm, id, site, slug } from "./client.mjs";

const workspace = { workspace: slug };
const name = z.string().trim().min(1).max(80);
const role = z.enum(["admin", "editor"]);
const email = z.email();
const access = { projects: z.array(slug), sites: z.array(slug) };
const member = { ...workspace, personId: id };
const team = { role, workspaceKeys: z.array(slug), ...confirm };
const version = { expectedVersion: z.int().nonnegative() };
const collectionId = z.string().max(39).regex(/^custom-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const fieldKey = z.string().regex(/^[a-z][A-Za-z0-9]{0,31}$/);
const collections = z.array(z.strictObject({
  id: collectionId, label: name, fields: z.array(z.strictObject({
    key: fieldKey, label: name, type: z.enum(["text","textarea","datetime","number","boolean","reference","image","file","video","link","select"]),
    required: z.boolean().optional(), helpText: z.string().max(160).optional(), format: z.literal("rich-text").optional(),
    collectionId: collectionId.optional(), cardinality: z.enum(["single","multiple"]).optional(),
    options: z.array(z.strictObject({ value: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), label: name })).min(1).max(24).optional()
  })).max(24)
})).max(16);

const ws = a => "/workspaces/" + a.workspace;
const website = a => ws(a) + "/sites/" + a.site;
const project = a => ws(a) + "/projects/" + a.projectKey;
const person = a => ws(a) + "/members/" + a.personId;

// A manual invitation link is a bearer credential. Leave it inside Source.
async function delivery(promise) {
  const { invitationId, delivery } = await promise;
  return { invitationId, delivery };
}

export function directory({ request, read, create, change }) {
  const agency = (path, method, body) => request(null, cms + "/agency" + path, method, body);
  read("list_workspaces", "List accessible workspaces with projects and websites.", {}, () => agency("/workspaces"));
  read("get_workspace", "Read workspace details and your capabilities.", workspace, a => agency(ws(a)));
  create("create_workspace", "Create a workspace. Use its returned key in subsequent calls.", { slug, name },
    a => agency("/workspaces", "POST", a));
  change("update_workspace", "Edit workspace name, address or logo. The workspace key stays fixed.",
    { ...workspace, name: name.optional(), slug: slug.optional(), logoUrl: z.url({ protocol: /^https$/ }).nullable().optional() },
    ({ workspace, ...body }) => agency(ws({ workspace }), "PATCH", body));
  change("delete_workspace", "Retire the workspace and ALL its websites.", { ...workspace, ...confirm },
    a => agency(ws(a), "DELETE"));

  read("list_projects", "List visible projects in this workspace.", workspace, async a => (await agency(ws(a))).projects);
  create("create_project", "Create a project in a workspace.", { ...workspace, slug, name },
    a => agency(ws(a) + "/projects", "POST", { name: a.name, slug: a.slug }));
  change("rename_project", "Rename a project without changing its key.", { ...workspace, projectKey: slug, name },
    a => agency(project(a), "PATCH", { name: a.name }));
  read("get_project_sharing", "Inspect content sharing for this project.", { ...workspace, projectKey: slug },
    a => agency(project(a) + "/sharing"));
  read("list_sites", "List accessible websites in a workspace.", workspace, async a => (await agency(ws(a))).sites);
  read("check_site_availability", "Check Source, GitHub, both Vercel projects and subdomains. Returns an alternative and repository visibility. Does not reserve names.",
    { ...site, projectKey: slug.optional() },
    a => agency(ws(a) + "/sites/availability", "POST", { slug: a.site, projectKey: a.projectKey }));
  create("create_site", "Create an empty website. For managed hosting check availability first, then pass visibility and confirm to generate the GitHub repository and two linked Vercel projects. Inspect hosting.state before continuing. Omit siteUrl on managed hosting.",
    { ...site, name, projectKey: slug.optional(), siteUrl: z.url({ protocol: /^https$/ }).optional(),
      visibility: z.enum(["public", "private"]).optional(), confirm: confirm.confirm.optional() },
    ({ workspace, site, ...body }) => agency(ws({ workspace }) + "/sites", "POST", { slug: site, ...body }));
  change("retry_site_setup", "Resume a failed website setup using only previously recorded resources and the original repository visibility.",
    { ...site, ...confirm }, a => agency(website(a) + "/provision", "POST", { confirm: true }));
  change("delete_site", "Retire a website from Source.", { ...site, ...confirm }, a => agency(website(a), "DELETE"));
  read("get_site_features", "Read site capabilities and inherited settings.", site, a => agency(website(a) + "/features"));
  change("set_site_features", "Replace features. Shared CMS supports forms and analytics. Null restores inheritance. A feature that still holds forms, products, customers or an analytics provider can't be switched off.",
    { ...site, features: z.array(slug).nullable(), ...confirm }, a => agency(website(a) + "/features", "PATCH", { features: a.features }));

  read("read_site_schema", "Read the schema version and custom collection definitions. Agency administrators only.", site, a => agency(website(a) + "/schema"));
  change("update_site_schema", "Send the full custom collection list after read_site_schema. Title and slug are automatic. Agency administrators only. Add collections, fields or select options, edit labels and helpText, or change required. A field can only become required, or be added as required, when no saved item has it empty. Plain textarea becomes text only without saved paragraphs, and text can always become textarea. No other type changes. A select field needs options with permanent values. Existing options cannot be removed. References must stay in this schema.",
    { ...site, ...version, collections, ...confirm },
    a => agency(website(a) + "/schema", "PATCH", { expectedVersion: a.expectedVersion, collections: a.collections }));
  const removal = { ...site, ...version, collectionId, ...confirm };
  const remove = kind => ({ workspace, site, ...body }) =>
    agency(website({ workspace, site }) + "/schema/remove", "POST", { ...body, kind });
  change("delete_collection", "Remove one empty, unreferenced custom collection.", removal, remove("collection"));
  change("delete_field", "Remove a custom field after all draft and live values are cleared.",
    { ...removal, fieldKey }, remove("field"));

  read("list_members", "List workspace members and invitations.", workspace, a => agency(ws(a) + "/members"));
  create("invite_editor", "Invite an editor only to the listed sites and projects. May send email.",
    { ...workspace, email, ...access, ...confirm }, a => delivery(agency(ws(a) + "/invitations/scoped", "POST",
      { email: a.email, role: "editor", access: { projects: a.projects, sites: a.sites } })));
  create("invite_workspace_member", "Invite a member to the entire workspace. Use invite_editor for limited access. May send email.",
    { ...workspace, email, role, ...confirm }, a => delivery(agency(ws(a) + "/invitations", "POST", { email: a.email, role: a.role })));
  change("restrict_editor", "Replace a workspace editor’s allowed projects and websites. Two empty lists revoke all site access.",
    { ...member, ...access, ...confirm }, a => agency(person(a) + "/access", "PATCH", { access: { projects: a.projects, sites: a.sites } }));
  change("grant_workspace_access", "Grant an editor access to every current and future site in this workspace.",
    { ...member, ...confirm }, a => agency(person(a) + "/access", "PATCH", { access: null }));
  change("set_member_role", "Change workspace role. Admin grants access across the workspace.",
    { ...member, role, ...confirm }, a => agency(person(a), "PATCH", { role: a.role }));
  change("remove_member", "Remove a workspace member.", { ...member, ...confirm }, a => agency(person(a), "DELETE"));
  read("list_team", "List agency teammates and pending invitations.", {}, () => agency("/team"));
  create("invite_teammate", "Invite an agency teammate. Admin grants agency-wide access. May send email.",
    { email, ...team }, a => delivery(agency("/team/invitations", "POST", { email: a.email, role: a.role, workspaceKeys: a.role === "editor" ? a.workspaceKeys : undefined })));
  change("update_teammate", "Replace agency role and workspace assignments.",
    { personId: id, ...team }, a => agency("/team/people/" + a.personId, "PATCH", { role: a.role, workspaceKeys: a.role === "editor" ? a.workspaceKeys : undefined }));
  change("remove_teammate", "Remove an agency teammate.", { personId: id, ...confirm }, a => agency("/team/people/" + a.personId, "DELETE"));
  change("resend_invitation", "Resend a pending invitation. May send email.", { invitationId: id, ...confirm },
    a => delivery(agency("/invitations/" + a.invitationId + "/resend", "POST", {})));
  change("revoke_invitation", "Revoke a pending invitation.", { invitationId: id, ...confirm },
    async a => ({ revoked: (await agency("/invitations/" + a.invitationId, "DELETE")).revoked }));
}
