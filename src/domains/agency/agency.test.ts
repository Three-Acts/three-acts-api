import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptInvitation,
  agencyCapabilities,
  applyCommand,
  assignSiteAccess,
  canOpenSite,
  changeMemberRole,
  changeTeamRole,
  createProject,
  createSite,
  createWorkspace,
  deleteProject,
  deleteWorkspace,
  directoryView,
  invitationAccount,
  inviteMember,
  inviteTeammate,
  isAgencyError,
  markNotificationsRead,
  meView,
  membersView,
  moveSite,
  notificationsView,
  readInvitation,
  removeMember,
  removeSite,
  removeTeammate,
  renameProject,
  resendInvitation,
  revokeInvitation,
  setWorkspaceAccess,
  slugify,
  teamView,
  transferOwnership,
  updateSettings,
  updateWorkspace,
  workspaceCapabilities,
  type AgencyDocument,
  type Command,
  type CommandContext,
  checkLogo,
  LOGO_MAX_BYTES
} from "./index.js";
import { SAMPLE_PEOPLE as P, sampleAgency } from "./sample.js";

const NOW = "2026-12-09T12:00:00.000Z";
let counter = 0;

function context(actorId: string, now = NOW): CommandContext {
  return { actorId, now, newId: (prefix) => `${prefix}-${++counter}`, newNonce: () => `nonce-${++counter}` };
}

function run<TInput, TResult>(doc: AgencyDocument, actorId: string, command: Command<TInput, TResult>, input: TInput) {
  return applyCommand(doc, command, context(actorId), input);
}

function refused<TInput>(doc: AgencyDocument, actorId: string, command: Command<TInput, unknown>, input: TInput, code: string, status?: number) {
  assert.throws(() => run(doc, actorId, command, input), (error: unknown) => {
    assert.ok(isAgencyError(error), String(error));
    assert.equal(error.code, code, error.message);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

const sample = () => sampleAgency(new Date(NOW));
const cedar = (doc: AgencyDocument) => doc.workspaces.find(({ key }) => key === "cedar-house")!;

test("roles resolve to the capabilities in the spec's matrix", () => {
  const doc = sample();
  const workspace = cedar(doc);
  assert.deepEqual(agencyCapabilities(doc, P.cameron.id), {
    manageWorkspaces: true, viewTeam: true, manageTeam: true, viewSettings: true, editSettings: true, transferOwnership: true
  });
  assert.equal(agencyCapabilities(doc, P.ama.id).transferOwnership, false);
  assert.equal(agencyCapabilities(doc, P.ama.id).manageTeam, true);
  assert.deepEqual(agencyCapabilities(doc, P.tom.id), {
    manageWorkspaces: false, viewTeam: true, manageTeam: false, viewSettings: true, editSettings: false, transferOwnership: false
  });
  assert.equal(agencyCapabilities(doc, P.hannah.id).viewTeam, false);

  assert.equal(workspaceCapabilities(doc, P.ama.id, workspace).delete, true);
  assert.equal(workspaceCapabilities(doc, P.ama.id, workspace).manageCollections, true);
  assert.equal(workspaceCapabilities(doc, P.tom.id, workspace).manageCollections, false);
  assert.deepEqual(workspaceCapabilities(doc, P.hannah.id, workspace), {
    open: true, manageSites: true, manageCollections: false, manageMembers: true, editorAccess: true, invite: true, editSettings: true, delete: false
  });
  assert.deepEqual(workspaceCapabilities(doc, P.daniel.id, workspace), {
    open: true, manageSites: false, manageCollections: false, manageMembers: false, invite: false, editSettings: false, delete: false
  });
  assert.equal(workspaceCapabilities(doc, P.sofia.id, workspace).open, false);
  assert.equal(workspaceCapabilities(doc, P.tom.id, workspace).open, true);
});

test("clients can invite only while the agency allows it; agency people always can", () => {
  const { doc } = run(sample(), P.cameron.id, updateSettings, { clientsCanInvite: false });
  assert.equal(workspaceCapabilities(doc, P.hannah.id, cedar(doc)).invite, false);
  assert.equal(workspaceCapabilities(doc, P.hannah.id, cedar(doc)).manageMembers, true);
  refused(doc, P.hannah.id, inviteMember, { key: "cedar-house", email: "new@cedarhouse.example", role: "editor" }, "forbidden", 403);
  const promoted = run(doc, P.hannah.id, changeMemberRole, { key: "cedar-house", personId: P.tom.id, role: "admin" }).doc;
  assert.equal(workspaceCapabilities(promoted, P.tom.id, cedar(promoted)).invite, true);
});

test("the directory lists only workspaces a person can open, A–Z, with counts", () => {
  const doc = sample();
  assert.deepEqual(directoryView(doc, P.cameron.id).map(({ name }) => name), [
    "Cedar House", "Fieldwork Studio", "Goodlight Market", "Northline Goods", "Rivet Works", "Stillwater House"
  ]);
  assert.deepEqual(directoryView(doc, P.tom.id).map(({ key }) => key), ["cedar-house", "northline-goods"]);
  const [view] = directoryView(doc, P.hannah.id);
  assert.equal(view.memberCount, 4);
  assert.equal(view.sites.length, 4);
  assert.equal(view.role, "admin");
  assert.equal(JSON.stringify(directoryView(doc, P.hannah.id)).includes("nonce"), false);
});

test("only completed managed sites advertise the deployed homepage thumbnail", () => {
  const doc = sample();
  const site = cedar(doc).sites[0];
  site.previewImageUrl = "https://images.example/original.jpg";
  const read = () => directoryView(doc, P.hannah.id)[0].sites[0];
  assert.equal(read().previewImageUrl, site.previewImageUrl);
  const key = "cedar-house/" + site.slug;
  doc.hosting = { [key]: {
    org: "org", team: "team_secret", repo: site.slug, visibility: "private", state: "working", step: "deploy",
    productionUrl: "https://cedar.vercel.app", stagingUrl: "https://cedar-staging.vercel.app"
  } };
  const binding = doc.hosting[key];
  assert.equal(read().previewImageUrl, site.previewImageUrl);
  binding.state = "ready";
  assert.equal(read().previewImageUrl, "https://cedar.vercel.app/three-acts-thumbnail.jpg");
  assert.doesNotMatch(JSON.stringify(read()), /team_secret|cedar-staging/);
  binding.productionUrl = "https://cedar.vercel.app.example";
  assert.equal(read().previewImageUrl, site.previewImageUrl);
});

test("team invitations respect roles, domains and duplicates", () => {
  const doc = sample();
  refused(doc, P.tom.id, inviteTeammate, { email: "new@studio.example", role: "editor" }, "forbidden");
  refused(doc, P.ama.id, inviteTeammate, { email: "new@elsewhere.example", role: "editor" }, "domain_not_allowed", 422);
  refused(doc, P.ama.id, inviteTeammate, { email: P.tom.email, role: "editor" }, "already_on_team", 409);
  refused(doc, P.ama.id, inviteTeammate, { email: "priya@studio.example", role: "editor" }, "already_invited");
  refused(doc, P.ama.id, inviteTeammate, { email: "new@studio.example", role: "owner" }, "invalid");
  const { doc: next, result } = run(doc, P.ama.id, inviteTeammate, { email: " New@Studio.example ", role: "editor", workspaceKeys: ["rivet-works"] });
  assert.equal(result.email, "new@studio.example");
  assert.deepEqual(result.target, { kind: "team", role: "editor", workspaceKeys: ["rivet-works"] });
  const admin = run(next, P.ama.id, inviteTeammate, { email: "boss@studio.example", role: "admin", workspaceKeys: ["rivet-works"] }).result;
  assert.deepEqual(admin.target, { kind: "team", role: "admin", workspaceKeys: [] });
});

test("only admins change teammates, never the owner or themselves", () => {
  const doc = sample();
  refused(doc, P.tom.id, changeTeamRole, { personId: P.sofia.id, role: "admin" }, "forbidden");
  refused(doc, P.ama.id, changeTeamRole, { personId: P.cameron.id, role: "editor" }, "forbidden");
  refused(doc, P.ama.id, changeTeamRole, { personId: P.ama.id, role: "editor" }, "forbidden");
  refused(doc, P.ama.id, removeTeammate, { personId: P.cameron.id }, "forbidden");
  const { doc: next } = run(doc, P.ama.id, changeTeamRole, { personId: P.sofia.id, role: "admin" });
  assert.equal(directoryView(next, P.sofia.id).length, 6);
  refused(next, P.ama.id, setWorkspaceAccess, { personId: P.sofia.id, workspaceKeys: [] }, "invalid");
});

test("workspace access for editors adds and removes memberships and notifies them", () => {
  const { doc } = run(sample(), P.cameron.id, setWorkspaceAccess, { personId: P.tom.id, workspaceKeys: ["cedar-house", "rivet-works"] });
  assert.deepEqual(directoryView(doc, P.tom.id).map(({ key }) => key), ["cedar-house", "rivet-works"]);
  const tomNews = notificationsView(doc, P.tom.id);
  assert.equal(tomNews[0].kind, "workspace_access_granted");
  assert.equal(tomNews[0].workspace.key, "rivet-works");
  assert.equal(tomNews[0].aboutYou, true);
  assert.equal(notificationsView(doc, P.ama.id).some(({ kind }) => kind === "workspace_access_granted"), false);
  refused(doc, P.cameron.id, setWorkspaceAccess, { personId: P.tom.id, workspaceKeys: ["gone"] }, "invalid");
});

test("removing a teammate takes every workspace away but keeps their person record", () => {
  const { doc } = run(sample(), P.ama.id, removeTeammate, { personId: P.tom.id });
  assert.equal(directoryView(doc, P.tom.id).length, 0);
  assert.ok(doc.people.some(({ id }) => id === P.tom.id));
  assert.equal(teamView(doc, P.ama.id, NOW).people.some(({ id }) => id === P.tom.id), false);
});

test("a workspace keeps at least one admin member", () => {
  const doc = sample();
  refused(doc, P.hannah.id, changeMemberRole, { key: "cedar-house", personId: P.hannah.id, role: "editor" }, "last_admin", 409);
  refused(doc, P.cameron.id, removeMember, { key: "cedar-house", personId: P.hannah.id }, "last_admin");
  const { doc: two } = run(doc, P.hannah.id, changeMemberRole, { key: "cedar-house", personId: P.daniel.id, role: "admin" });
  const { doc: demoted } = run(two, P.daniel.id, changeMemberRole, { key: "cedar-house", personId: P.hannah.id, role: "editor" });
  assert.equal(cedar(demoted).members.find(({ personId }) => personId === P.hannah.id)?.role, "editor");
  // A teammate who is a workspace's only admin can't be unticked or removed until someone else is.
  const { doc: tomAdmin } = run(sample(), P.ama.id, changeMemberRole, { key: "northline-goods", personId: P.tom.id, role: "admin" });
  refused(tomAdmin, P.ama.id, removeTeammate, { personId: P.tom.id }, "last_admin");
  refused(tomAdmin, P.ama.id, setWorkspaceAccess, { personId: P.tom.id, workspaceKeys: ["cedar-house"] }, "last_admin");
});

test("editors can't manage members and see no invitations", () => {
  const doc = sample();
  refused(doc, P.daniel.id, changeMemberRole, { key: "cedar-house", personId: P.lena.id, role: "admin" }, "forbidden");
  refused(doc, P.daniel.id, removeMember, { key: "cedar-house", personId: P.lena.id }, "forbidden");
  refused(doc, P.daniel.id, inviteMember, { key: "cedar-house", email: "x@cedarhouse.example", role: "editor" }, "forbidden");
  assert.equal(membersView(doc, P.daniel.id, "cedar-house", NOW).invitations, undefined);
  assert.equal(teamView(doc, P.tom.id, NOW).invitations, undefined);
  assert.deepEqual(teamView(doc, P.tom.id, NOW).people.find(({ id }) => id === P.tom.id)?.workspaces, { count: 2 });
  assert.deepEqual(teamView(doc, P.ama.id, NOW).people.find(({ id }) => id === P.tom.id)?.workspaces, { count: 2, keys: ["cedar-house", "northline-goods"] });
});

test("someone outside a workspace gets not-found rather than a hint it exists", () => {
  const doc = sample();
  refused(doc, P.sofia.id, inviteMember, { key: "cedar-house", email: "x@cedarhouse.example", role: "editor" }, "not_found", 404);
  refused(doc, P.hannah.id, updateWorkspace, { key: "fieldwork-studio", name: "Mine" }, "not_found");
  assert.throws(() => membersView(doc, P.sofia.id, "cedar-house", NOW));
});

test("members view tags agency people and names the agency admins", () => {
  const view = membersView(sample(), P.cameron.id, "cedar-house", NOW);
  assert.deepEqual(view.members.map(({ name, agency }) => [name, agency]), [
    ["Hannah Reid", false], ["Daniel Okoye", false], ["Lena Fischer", false], ["Tom Becker", true]
  ]);
  assert.deepEqual(view.agencyAdmins.map(({ name }) => name), ["Cameron Cole", "Ama Mensah"]);
  assert.deepEqual(view.invitations?.map(({ email }) => email), ["marco@cedarhouse.example"]);
});

test("workspace invitations refuse existing members, including agency admins", () => {
  const doc = sample();
  refused(doc, P.hannah.id, inviteMember, { key: "cedar-house", email: P.lena.email, role: "editor" }, "already_member");
  refused(doc, P.hannah.id, inviteMember, { key: "cedar-house", email: P.ama.email, role: "editor" }, "already_member");
  refused(doc, P.hannah.id, inviteMember, { key: "cedar-house", email: "marco@cedarhouse.example", role: "editor" }, "already_invited");
  const { result } = run(doc, P.hannah.id, inviteMember, { key: "cedar-house", email: "nia@cedarhouse.example", role: "admin" });
  assert.deepEqual(result.target, { kind: "workspace", workspaceKey: "cedar-house", role: "admin" });
});

test("workspace copy checks the sponsor, resend checks the viewer and a renewed link replaces the sponsor", () => {
  const key = "cedar-house";
  const sent = run(sample(), P.hannah.id, inviteMember, { key, email: "elle@brand.example", role: "editor" });
  const { doc } = run(sent.doc, P.cameron.id, updateSettings, { teamDomains: ["brand.example"] });
  const invitationId = sent.result.id;
  const view = (directory: AgencyDocument, viewer: string) =>
    membersView(directory, viewer, key, NOW).invitations?.find(({ id }) => id === invitationId);
  assert.equal(view(doc, P.hannah.id)?.blocked, "domain_reserved");
  assert.equal(view(doc, P.hannah.id)?.canResend, false);
  refused(doc, "", acceptInvitation, { invitationId, name: "Elle", passwordHash: "hash" }, "invitation_withdrawn", 410);
  refused(doc, P.hannah.id, resendInvitation, { invitationId }, "forbidden", 403);
  refused(doc, P.ama.id, readInvitation, { invitationId }, "invitation_withdrawn", 410);
  assert.equal(view(doc, P.ama.id)?.canResend, true);
  const renewed = run(doc, P.ama.id, resendInvitation, { invitationId });
  assert.equal(renewed.result.invitedBy, P.ama.id);
  assert.notEqual(renewed.result.nonce, sent.result.nonce);
  assert.equal(view(renewed.doc, P.hannah.id)?.blocked, undefined);
  assert.equal(view(renewed.doc, P.hannah.id)?.canResend, false);
  assert.equal(run(renewed.doc, P.hannah.id, readInvitation, { invitationId }).result.nonce, renewed.result.nonce);
  refused(renewed.doc, P.hannah.id, resendInvitation, { invitationId }, "forbidden", 403);
  const accepted = run(renewed.doc, "", acceptInvitation, { invitationId, name: "Elle", passwordHash: "hash" });
  assert.ok(cedar(accepted.doc).members.some(({ personId }) => personId === accepted.result.id));
});

test("expired links cannot be copied but the new sender can renew them", () => {
  const doc = sample();
  const later = context(P.cameron.id, "2027-02-01T00:00:00.000Z");
  assert.equal(teamView(doc, P.cameron.id, later.now).invitations?.find(({ id }) => id === "inv-priya")?.canResend, true);
  assert.throws(() => applyCommand(doc, readInvitation, later, { invitationId: "inv-priya" }),
    (error: unknown) => isAgencyError(error) && error.code === "invitation_expired");
  assert.ok(applyCommand(doc, resendInvitation, later, { invitationId: "inv-priya" }).result.expiresAt > later.now);
});

test("resend rotates the link, revoke removes it, and only managers can do either", () => {
  const doc = sample();
  refused(doc, P.daniel.id, resendInvitation, { invitationId: "inv-marco" }, "not_found");
  refused(doc, P.hannah.id, resendInvitation, { invitationId: "inv-priya" }, "not_found");
  const later = "2026-12-20T12:00:00.000Z";
  const resent = applyCommand(doc, resendInvitation, context(P.hannah.id, later), { invitationId: "inv-marco" });
  assert.notEqual(resent.result.nonce, "sample-marco");
  assert.equal(resent.result.expiresAt, "2027-01-03T12:00:00.000Z");
  const { doc: revoked } = run(doc, P.cameron.id, revokeInvitation, { invitationId: "inv-priya" });
  assert.equal(revoked.invitations.some(({ id }) => id === "inv-priya"), false);
});

test("accepting a team invitation creates the person with access to the chosen workspaces", () => {
  const doc = sample();
  const invitation = doc.invitations.find(({ id }) => id === "inv-priya")!;
  assert.equal(invitationAccount(doc, invitation), "new");
  refused(doc, "", acceptInvitation, { invitationId: "inv-priya", name: "Priya Shah" }, "required");
  const { doc: next, result } = run(doc, "", acceptInvitation, { invitationId: "inv-priya", name: "Priya Shah", passwordHash: "hash" });
  assert.equal(result.name, "Priya Shah");
  assert.equal(meView(next, result.id).role, "editor");
  assert.deepEqual(directoryView(next, result.id).map(({ key }) => key), ["cedar-house", "rivet-works"]);
  assert.equal(next.invitations.some(({ id }) => id === "inv-priya"), false);
  const cameronNews = notificationsView(next, P.cameron.id);
  assert.equal(cameronNews[0].kind, "invitation_accepted");
  assert.equal(cameronNews[0].aboutYou, true);
  refused(next, "", acceptInvitation, { invitationId: "inv-priya", name: "Again", passwordHash: "hash" }, "not_found");
});

test("accepting never replaces an existing password and refuses expired links", () => {
  let doc = sample();
  doc.people.find(({ id }) => id === P.lena.id)!.passwordHash = "existing";
  doc = run(doc, P.hannah.id, removeMember, { key: "cedar-house", personId: P.lena.id }).doc;
  doc = run(doc, P.hannah.id, inviteMember, { key: "cedar-house", email: P.lena.email, role: "admin" }).doc;
  const invitationId = doc.invitations.at(-1)!.id;
  assert.equal(invitationAccount(doc, doc.invitations.at(-1)!), "existing");
  refused(doc, "", acceptInvitation, { invitationId, name: "Takeover", passwordHash: "attacker" }, "password_required", 401);
  const { doc: accepted } = run(doc, "", acceptInvitation, { invitationId, passwordVerified: true });
  const lena = accepted.people.find(({ id }) => id === P.lena.id)!;
  assert.equal(lena.passwordHash, "existing");
  assert.equal(lena.name, "Lena Fischer");
  assert.equal(cedar(accepted).members.find(({ personId }) => personId === P.lena.id)?.role, "admin");
});

test("expired invitations can't be accepted", () => {
  assert.throws(
    () => applyCommand(sample(), acceptInvitation, context("", "2027-02-01T00:00:00.000Z"), { invitationId: "inv-marco", name: "Marco", passwordHash: "h" }),
    (error: unknown) => isAgencyError(error) && error.code === "invitation_expired" && error.status === 410
  );
});

test("a passwordless person who already has access can't be claimed through an invitation link", () => {
  let doc = sample();
  doc = run(doc, P.ama.id, inviteMember, { key: "rivet-works", email: P.daniel.email, role: "editor" }).doc;
  refused(doc, "", acceptInvitation, { invitationId: doc.invitations.at(-1)!.id, name: "Not Daniel", passwordHash: "attacker" }, "account_needs_password");
});

test("team invitations re-check the allowed domains when accepted", () => {
  let doc = sample();
  doc = run(doc, P.cameron.id, updateSettings, { teamDomains: ["agency.example"] }).doc;
  refused(doc, "", acceptInvitation, { invitationId: "inv-priya", name: "Priya", passwordHash: "h" }, "forbidden");
});

test("workspace addresses are unique, never reuse a retired key, and keep the key", () => {
  let doc = sample();
  refused(doc, P.tom.id, createWorkspace, { name: "New", slug: "new" }, "forbidden");
  refused(doc, P.ama.id, createWorkspace, { name: "Cedar again", slug: "cedar-house" }, "address_taken", 409);
  refused(doc, P.ama.id, createWorkspace, { name: "Default", slug: "default" }, "address_taken");
  refused(doc, P.ama.id, createWorkspace, { name: "Bad", slug: "Bad Slug" }, "invalid", 422);
  refused(doc, P.ama.id, createWorkspace, { name: " ", slug: "blank" }, "required");
  const created = run(doc, P.ama.id, createWorkspace, { name: "Harbour Lane", slug: "harbour-lane" });
  doc = created.doc;
  assert.equal(created.result.key, "harbour-lane");
  assert.equal(directoryView(doc, P.ama.id).some(({ key }) => key === "harbour-lane"), true);
  assert.equal(directoryView(doc, P.tom.id).some(({ key }) => key === "harbour-lane"), false);

  doc = run(doc, P.hannah.id, updateWorkspace, { key: "cedar-house", slug: "cedar" }).doc;
  assert.deepEqual([cedar(doc).key, cedar(doc).slug], ["cedar-house", "cedar"]);
  refused(doc, P.ama.id, createWorkspace, { name: "Squatter", slug: "cedar-house" }, "address_taken");
  refused(doc, P.ama.id, updateWorkspace, { key: "rivet-works", slug: "cedar" }, "address_taken");
  doc = run(doc, P.hannah.id, updateWorkspace, { key: "cedar-house", slug: "cedar-house" }).doc;
  assert.equal(cedar(doc).slug, "cedar-house");
  refused(doc, P.ama.id, createWorkspace, { name: "Old address", slug: "cedar" }, "address_taken");
  refused(doc, P.daniel.id, updateWorkspace, { key: "cedar-house", name: "Renamed" }, "forbidden");

  refused(doc, P.hannah.id, deleteWorkspace, { key: "cedar-house" }, "forbidden");
  doc = run(doc, P.ama.id, deleteWorkspace, { key: "rivet-works" }).doc;
  assert.equal(doc.invitations.find(({ id }) => id === "inv-priya")?.target.kind === "team" &&
    (doc.invitations.find(({ id }) => id === "inv-priya")!.target as { workspaceKeys: string[] }).workspaceKeys.includes("rivet-works"), false);
  refused(doc, P.ama.id, createWorkspace, { name: "Rivet Works", slug: "rivet-works" }, "address_taken");
});

test("sites: admins add and remove them, slugs are never reused, websites must be https origins", () => {
  let doc = sample();
  refused(doc, P.daniel.id, createSite, { key: "cedar-house", name: "Spring launch", slug: "spring-launch" }, "forbidden");
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Journal", slug: "journal" }, "address_taken");
  // The workspace's own Members and Settings pages share the address space with its sites.
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Settings", slug: "settings" }, "address_reserved", 409);
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Members", slug: "members" }, "address_reserved");
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Spring", slug: "spring", siteUrl: "spring.example" }, "invalid");
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Spring", slug: "spring", siteUrl: "http://spring.example" }, "invalid");
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Spring", slug: "spring", siteUrl: "https://spring.example/path" }, "invalid");
  const created = run(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Spring launch", slug: "spring-launch", siteUrl: "https://spring.example/" });
  assert.equal(created.result.siteUrl, "https://spring.example");
  assert.deepEqual(created.result.features, []);
  doc = created.doc;
  assert.equal(notificationsView(doc, P.cameron.id)[0].kind, "site_added");
  doc = run(doc, P.hannah.id, removeSite, { key: "cedar-house", siteSlug: "spring-launch" }).doc;
  refused(doc, P.hannah.id, createSite, { key: "cedar-house", name: "Spring again", slug: "spring-launch" }, "address_taken");
  const local = applyCommand(doc, createSite, { ...context(P.hannah.id), allowLocalHttp: true }, { key: "cedar-house", name: "Local", slug: "local", siteUrl: "http://localhost:4321" });
  assert.equal(local.result.siteUrl, "http://localhost:4321");
});

test("moving a site updates inherited project access while keeping direct site grants", () => {
  const key = "cedar-house";
  const admin = P.hannah.id;
  let doc = run(sample(), admin, createProject, { key, slug: "catalogue", name: "Catalogue" }).doc;
  doc = run(doc, admin, assignSiteAccess, { key, personId: P.daniel.id, access: { projects: ["catalogue"], sites: [] } }).doc;
  doc = run(doc, admin, assignSiteAccess, { key, personId: P.lena.id, access: { projects: [], sites: ["shop"] } }).doc;
  const open = (personId: string) => canOpenSite(doc, personId, cedar(doc), "shop");
  const move = { key, siteSlug: "shop", projectKey: "catalogue" };
  refused(doc, P.daniel.id, moveSite, move, "forbidden");
  assert.equal(open(P.daniel.id), false);
  doc = run(doc, admin, moveSite, move).doc;
  assert.equal(open(P.daniel.id), true);
  assert.equal(open(P.lena.id), true);
  doc = run(doc, admin, moveSite, { ...move, projectKey: null }).doc;
  assert.equal(open(P.daniel.id), false);
  assert.equal(open(P.lena.id), true);
});

test("deleting a project revokes its grants even when a detached site keeps the same key", () => {
  const key = "cedar-house";
  const admin = P.hannah.id;
  const projectKey = "shop";
  let doc = run(sample(), admin, renameProject, { key, projectKey, name: "Storefront" }).doc;
  doc = run(doc, admin, assignSiteAccess, { key, personId: P.daniel.id, access: { projects: [projectKey], sites: [] } }).doc;
  doc = run(doc, admin, assignSiteAccess, { key, personId: P.lena.id, access: { projects: [projectKey], sites: ["shop"] } }).doc;
  refused(doc, P.daniel.id, deleteProject, { key, projectKey }, "forbidden");
  assert.equal(canOpenSite(doc, P.daniel.id, cedar(doc), "shop"), true);
  doc = run(doc, admin, deleteProject, { key, projectKey }).doc;
  assert.equal(canOpenSite(doc, P.daniel.id, cedar(doc), "shop"), false);
  assert.deepEqual(directoryView(doc, P.daniel.id)[0].sites, []);
  assert.equal(canOpenSite(doc, P.lena.id, cedar(doc), "shop"), true);
  assert.equal(canOpenSite(doc, P.tom.id, cedar(doc), "journal"), true);
});

test("recreating a project cannot revive grants from memberships or invitations", () => {
  const key = "cedar-house";
  const admin = P.hannah.id;
  const projectKey = "catalogue";
  const project = { key, slug: projectKey, name: "Catalogue" };
  const access = { projects: [projectKey], sites: [] };
  let doc = run(sample(), admin, createProject, project).doc;
  doc = run(doc, admin, createProject, { key, slug: "news", name: "News" }).doc;
  doc = run(doc, admin, assignSiteAccess, { key, personId: P.daniel.id, access }).doc;
  const invited = run(doc, admin, inviteMember, {
    key, email: "editor@cedarhouse.example", role: "editor", access: { projects: [projectKey, "news"], sites: ["main"] }
  });
  doc = run(invited.doc, P.ama.id, createProject, { ...project, key: "northline-goods" }).doc;
  doc = run(doc, P.ama.id, assignSiteAccess, { key: "northline-goods", personId: P.tom.id, access }).doc;
  const other = run(doc, P.ama.id, inviteMember, { key: "northline-goods", email: "client@northline.example", role: "editor", access });
  doc = run(other.doc, admin, deleteProject, { key, projectKey }).doc;
  assert.deepEqual(doc.invitations.find(i => i.id === other.result.id), other.result);
  assert.deepEqual(doc.workspaces.find(w => w.key === "northline-goods")?.members[0].access, access);
  doc = run(doc, admin, createProject, project).doc;
  doc = run(doc, admin, moveSite, { key, siteSlug: "shop", projectKey }).doc;
  const accepted = run(doc, "", acceptInvitation, { invitationId: invited.result.id, name: "Editor", passwordHash: "hash" });
  const workspace = cedar(accepted.doc);
  assert.equal(canOpenSite(accepted.doc, P.daniel.id, workspace, "shop"), false);
  assert.equal(canOpenSite(accepted.doc, accepted.result.id, workspace, "shop"), false);
  assert.deepEqual(workspace.members.find(m => m.personId === accepted.result.id)?.access, { projects: ["news"], sites: ["main"] });
});

test("ownership moves only from the owner to an admin", () => {
  const doc = sample();
  refused(doc, P.ama.id, transferOwnership, { personId: P.ama.id }, "forbidden");
  refused(doc, P.cameron.id, transferOwnership, { personId: P.tom.id }, "invalid");
  const { doc: next } = run(doc, P.cameron.id, transferOwnership, { personId: P.ama.id });
  assert.equal(meView(next, P.ama.id).role, "owner");
  assert.equal(meView(next, P.cameron.id).role, "admin");
  assert.equal(next.team.filter(({ role }) => role === "owner").length, 1);
});

test("agency settings validate each field and only admins save them", () => {
  const doc = sample();
  refused(doc, P.tom.id, updateSettings, { name: "Mine" }, "forbidden");
  refused(doc, P.ama.id, updateSettings, { name: "" }, "required");
  refused(doc, P.ama.id, updateSettings, { replyTo: "not-an-email" }, "invalid");
  refused(doc, P.ama.id, updateSettings, { teamDomains: ["not a domain"] }, "invalid");
  const { result } = run(doc, P.ama.id, updateSettings, { name: "Studio", replyTo: "", teamDomains: ["@Studio.example", "agency.example"] });
  assert.deepEqual(result, { name: "Studio", replyTo: undefined, teamDomains: ["studio.example", "agency.example"], clientsCanInvite: true });
});

test("notifications are filtered by access and marked read per person", () => {
  const doc = sample();
  const cameron = notificationsView(doc, P.cameron.id);
  assert.deepEqual(cameron.map(({ kind, unread }) => [kind, unread]), [
    ["invitation_accepted", true], ["site_published", true], ["site_added", false]
  ]);
  assert.equal(meView(doc, P.cameron.id).unreadNotifications, 2);
  assert.equal(notificationsView(doc, P.sofia.id).length, 0);
  const { doc: read } = run(doc, P.cameron.id, markNotificationsRead, undefined);
  assert.equal(meView(read, P.cameron.id).unreadNotifications, 0);
  assert.equal(meView(read, P.ama.id).unreadNotifications, 3);
});

test("commands never change the document they were given", () => {
  const doc = sample();
  const before = JSON.stringify(doc);
  run(doc, P.ama.id, createWorkspace, { name: "Harbour Lane", slug: "harbour-lane" });
  run(doc, P.hannah.id, removeMember, { key: "cedar-house", personId: P.lena.id });
  assert.equal(JSON.stringify(doc), before);
});

test("slugify turns names into addresses", () => {
  assert.equal(slugify("Cedar House & Co."), "cedar-house-co");
  assert.equal(slugify("  Café Ünïcode  "), "cafe-unicode");
  assert.equal(slugify("!!!"), "");
  assert.equal(slugify("a".repeat(60)).length, 48);
});

test("workspace logos: square PNGs of 128 px or more, square SVGs without scripts", () => {
  const png = (width: number, height: number) => {
    const bytes = new Uint8Array(33);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return bytes;
  };
  const svg = (source: string) => new TextEncoder().encode(source);
  const rejected = (type: string, bytes: Uint8Array) => assert.throws(() => checkLogo(type, bytes), (error: unknown) =>
    isAgencyError(error) && error.status === 422 && error.code === "logo_rejected" && error.field === "logo");

  assert.equal(checkLogo("image/png", png(256, 256)), "image/png");
  assert.equal(checkLogo("image/png", png(128, 128)), "image/png");
  rejected("image/png", png(64, 64));
  rejected("image/png", png(400, 200));
  rejected("image/png", svg("not a png at all, just text"));
  rejected("image/jpeg", png(256, 256));
  rejected("image/png", new Uint8Array(LOGO_MAX_BYTES + 1));

  assert.equal(checkLogo("image/svg+xml", svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>')), "image/svg+xml");
  assert.equal(checkLogo("image/svg+xml", svg('<?xml version="1.0"?><svg width="64" height="64"></svg>')), "image/svg+xml");
  rejected("image/svg+xml", svg('<svg viewBox="0 0 200 50"></svg>'));
  rejected("image/svg+xml", svg('<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>'));
  rejected("image/svg+xml", svg('<svg viewBox="0 0 24 24" onload="alert(1)"></svg>'));
  rejected("image/svg+xml", svg("<html></html>"));
});
