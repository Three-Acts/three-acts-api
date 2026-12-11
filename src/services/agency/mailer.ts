import { escapeHtml, sendEmail } from "../email.js";
import { isHosted } from "../workspaces.js";

export { EmailDeliveryError } from "../email.js";

export type InvitationEmail = {
  to: string;
  agencyName: string;
  inviterName: string;
  /** What the invitation opens, e.g. "Cedar House" or "the Three Acts Studio team". */
  joining: string;
  url: string;
  expiresAt: string;
  replyTo?: string;
};

/** `email`: the provider accepted it. `link`: no provider is configured, so the inviter copies the link. */
export type Delivery = "email" | "link";

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

export function invitationMessage(email: InvitationEmail): { subject: string; text: string; html: string } {
  const subject = `${email.inviterName} invited you to ${email.joining}`;
  const expires = formatDate(email.expiresAt);
  const text = [
    `${email.inviterName} invited you to ${email.joining} on ${email.agencyName}'s CMS.`,
    "",
    `Accept the invitation: ${email.url}`,
    "",
    `The link works once and expires on ${expires}. If you weren't expecting it, you can ignore this email.`
  ].join("\n");
  const html = [
    `<p>${escapeHtml(email.inviterName)} invited you to ${escapeHtml(email.joining)} on ${escapeHtml(email.agencyName)}'s CMS.</p>`,
    `<p><a href="${escapeHtml(email.url)}">Accept the invitation</a></p>`,
    `<p>The link works once and expires on ${escapeHtml(expires)}. If you weren't expecting it, you can ignore this email.</p>`
  ].join("\n");
  return { subject, text, html };
}

/**
 * Sends an invitation through the configured email provider. Without one,
 * local development logs the link and every environment returns `link`, so
 * the CMS tells the inviter to copy it instead.
 */
export async function sendInvitationEmail(email: InvitationEmail): Promise<Delivery> {
  const delivery = await sendEmail({ to: email.to, ...invitationMessage(email), replyTo: email.replyTo });
  if (delivery === "unconfigured") {
    if (!isHosted()) console.info(`[agency] invitation for ${email.to}: ${email.url}`);
    return "link";
  }
  return "email";
}
