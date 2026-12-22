import { canOpenSite, findPersonByEmail, workspaceRole } from "../../domains/agency/index.js";
import { cmsOrigin, loadAgency } from "../agency/service.js";
import { getCmsAuthMode, getCmsEditors } from "../auth/config.js";
import { mayViewCollection } from "../auth/operations.js";
import { escapeHtml, sendSiteEmail } from "../email.js";
import { agencyEnabled, currentSite, currentWorkspace, workspaceEnv, workspacesEnabled } from "../workspaces.js";

/** A true entry enables only the queue. An email additionally requests a link. */
export function inboxRule(form: unknown): { recipient?: string } | undefined {
  const configured = workspaceEnv("FORM_INBOX");
  if (!configured || typeof form !== "string") return;
  try {
    const rules: unknown = JSON.parse(configured);
    if (!rules || typeof rules !== "object" || !Object.hasOwn(rules, form)) return;
    const entry: unknown = Reflect.get(rules, form);
    if (entry === true) return {};
    if (typeof entry === "string" && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(entry)) return { recipient: entry.toLowerCase() };
  } catch {
    // An invalid optional setting must never block the form.
    console.warn("[forms] Check FORM_INBOX configuration.");
  }
}

/** Resolve the recipient against current membership, never a public request value. */
async function inboxAddress(email: string): Promise<string | undefined> {
  const workspace = currentWorkspace();
  const site = currentSite();
  if (!workspace || !site || !workspacesEnabled()) return;
  let slug = workspace.slug;
  if (agencyEnabled()) {
    const { doc } = await loadAgency({ fresh: true });
    const client = doc.workspaces.find(({ key }) => key === workspace.key);
    const person = findPersonByEmail(doc, email);
    if (!client || !person || !canOpenSite(doc, person.id, client, site.slug)) return;
    const role = workspaceRole(doc, person.id, client);
    if (!role || !mayViewCollection("form-submissions", { ...person, scope: "cms", role })) return;
    slug = client.slug;
  } else {
    if (!workspace.members.includes(email)) return;
    if (getCmsAuthMode() === "env" && !getCmsEditors().some((member) => member.email === email)) return;
    if (!mayViewCollection("form-submissions", { id: email, email, scope: "cms", name: "" })) return;
  }
  return new URL(`/workspaces/${slug}/${site.slug}#forms/`, cmsOrigin()).href;
}

/** One attempt, only after a durable insert. The shared unread badge survives mail failure. */
export async function notifyResponder(email: string, recordId: string): Promise<void> {
  try {
    const address = await inboxAddress(email);
    if (!address) return;
    const url = address + encodeURIComponent(recordId);
    const result = await sendSiteEmail({
      to: email,
      subject: "New form submission",
      text: `Sign in to read the submission: ${url}`,
      html: `<p><a href="${escapeHtml(url)}">Sign in to read the submission</a></p>`
    });
    if (result === "email") return;
  } catch {
    // Provider details may contain recipient data.
  }
  console.warn("[forms] Could not send the link. The submission remains unread.");
}
