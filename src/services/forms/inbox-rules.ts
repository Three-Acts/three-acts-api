import { currentSite, sharedCms, workspaceEnv } from "../workspaces.js";

/** `recipient` is the operator's FORM_INBOX address. `recipients` were chosen by the site's administrators. */
export type InboxRule = { recipient?: string; recipients?: string[] };

/** Sites with a shared unread queue. */
export function hasSharedInbox(): boolean {
  return Boolean(sharedCms() || currentSite()?.forms?.recipients || workspaceEnv("FORM_INBOX"));
}

/** Stored addresses win. In FORM_INBOX, true enables only the queue and an email also requests a link. */
export function inboxRule(form: unknown): InboxRule | undefined {
  if (typeof form !== "string") return;
  const stored = currentSite()?.forms?.recipients;
  if (stored) return { recipients: Object.hasOwn(stored.forms, form) ? stored.forms[form] : stored.default };
  // Submissions on a shared website always start unread.
  const queueOnly = sharedCms() ? {} : undefined;
  const configured = workspaceEnv("FORM_INBOX");
  if (!configured) return queueOnly;
  try {
    const rules: unknown = JSON.parse(configured);
    if (!rules || typeof rules !== "object" || !Object.hasOwn(rules, form)) return queueOnly;
    const entry: unknown = Reflect.get(rules, form);
    if (entry === true) return {};
    if (typeof entry === "string" && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(entry)) return { recipient: entry.toLowerCase() };
  } catch {
    // An invalid optional setting must never block the form.
    console.warn("[forms] Check FORM_INBOX configuration.");
  }
  return queueOnly;
}
