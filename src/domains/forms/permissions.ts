type Permission = "yes" | "no" | "unconfirmed";
type Choices = { replyConsent: Permission; marketingConsent: Permission };

const unknown: Choices = { replyConsent: "unconfirmed", marketingConsent: "unconfirmed" };

/** A legacy flag or a custom answer never implies permission for a particular use. */
export function submissionPermissions(form: unknown, revision: unknown, choice: unknown): Choices {
  if (revision !== `${form}-v1` || typeof choice !== "boolean") return unknown;
  const answer = choice ? "yes" : "no";
  if (form === "newsletter") return { ...unknown, marketingConsent: answer };
  if (form === "contact" || form === "inquiry") return { ...unknown, replyConsent: answer };
  return unknown;
}

/** A backup carries explicit answers. Never promote an old raw checkbox. */
export function restoredPermissions(row: Record<string, unknown>) {
  const answer = row.form === "newsletter" ? row.marketingConsent : row.replyConsent;
  return submissionPermissions(row.form, row.formRevision, answer === "yes" ? true : answer === "no" ? false : undefined);
}
