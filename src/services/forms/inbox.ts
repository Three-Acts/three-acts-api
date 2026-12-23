import { canOpenSite, findPersonByEmail, workspaceRole } from "../../domains/agency/index.js";
import { cmsOrigin, loadAgency } from "../agency/service.js";
import { getCmsAuthMode, getCmsEditors } from "../auth/config.js";
import { mayViewCollection } from "../auth/operations.js";
import { escapeHtml, sendSiteEmail } from "../email.js";
import { agencyEnabled, currentSite, currentWorkspace, workspacesEnabled } from "../workspaces.js";
import type { SubmissionAnswer } from "../../contracts/forms/index.js";
import type { CmsRecord } from "../../domains/cms-schema/index.js";
import { consumeSiteBudget } from "../request-limit.js";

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

/** Submissions per website that may send email in 10 minutes, whatever the number of recipients. */
const NOTIFICATION_BUDGET = 20;

type Answer = { label: string; text: string };

function answerText({ value, optionLabel }: SubmissionAnswer): string {
  const show = (item: string | number | boolean) => typeof item === "boolean" ? (item ? "Yes" : "No") : String(item);
  return optionLabel ?? (Array.isArray(value) ? value.map(show).join(", ") : show(value));
}

function answersOf(values: Partial<CmsRecord["values"]>): Answer[] {
  const custom = typeof values.customFields === "string" && values.customFields
    ? (JSON.parse(values.customFields) as { fields: SubmissionAnswer[] }).fields : [];
  return [
    { label: "Name", text: String(values.submittedBy ?? "") },
    { label: "Email", text: String(values.email ?? "") },
    { label: "Company", text: String(values.company ?? "") },
    { label: "Phone", text: String(values.phone ?? "") },
    { label: "Message", text: String(values.message ?? "") },
    ...custom.map((answer) => ({ label: answer.label, text: answerText(answer) })),
    { label: "Attached PDF", text: String(values.briefName ?? "") }
  ].filter(({ text }) => text.trim());
}

function answersEmail(site: string, answers: Answer[], url: string) {
  const escaped = (value: string) => escapeHtml(value).replace(/\r\n?|\n/g, "<br>");
  return {
    subject: `New form submission from ${site}`,
    text: [...answers.map(({ label, text }) => `${label}: ${text}`), `Open it in Source: ${url}`].join("\n\n"),
    html: answers.map(({ label, text }) => `<p><strong>${escapeHtml(label)}</strong><br>${escaped(text)}</p>`).join("") +
      `<p><a href="${escapeHtml(url)}">Open it in Source</a></p>`
  };
}

function noticeEmail(site: string) {
  const text = `${site} has a new form submission. The answers are left out because this address can't read submissions in Source. ` +
    "Someone with access can open it there.";
  return { subject: `New form submission from ${site}`, text, html: `<p>${escapeHtml(text)}</p>` };
}

/**
 * Emails the addresses chosen in Source, after a durable insert. The answers
 * go only to people who can read this inbox right now. Everyone else is told
 * that something arrived. The unread entry remains if nothing can be sent.
 */
export async function notifyRecipients(recipients: string[], recordId: string, values: Partial<CmsRecord["values"]>): Promise<void> {
  if (!recipients.length) return;
  try {
    if (!(await consumeSiteBudget("forms-email", "site", "*", NOTIFICATION_BUDGET))) {
      console.warn("[forms] Notification allowance used. The submission remains unread.");
      return;
    }
    const site = currentSite()?.name ?? "Your website";
    const answers = answersOf(values);
    const results = await Promise.allSettled(recipients.map(async (to) => {
      const address = await inboxAddress(to);
      return sendSiteEmail({ to, ...(address ? answersEmail(site, answers, address + encodeURIComponent(recordId)) : noticeEmail(site)) });
    }));
    if (results.every((result) => result.status === "fulfilled" && result.value === "email")) return;
  } catch {
    // Provider details may contain recipient data or answers.
  }
  console.warn("[forms] Could not send every notification. The submission remains unread.");
}
