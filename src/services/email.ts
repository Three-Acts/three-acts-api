import { ApiError } from "./http.js";
import { currentSite, workspaceEnv } from "./workspaces.js";

export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
};

export class EmailDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);

/**
 * Sends through `EMAIL_PROVIDER`. Only Resend is wired today (`RESEND_API_KEY`,
 * `EMAIL_FROM`). Returns `unconfigured` when no provider is set, so each
 * caller decides what that means (the agency hands over a link; site account
 * emails are simply not sent). A provider that is set but broken throws.
 *
 * This is the agency's own sender, for invitations and editor accounts. Email
 * from a client's site goes through `sendSiteEmail`.
 */
export async function sendEmail(message: EmailMessage, timeoutMs = 10_000): Promise<"email" | "unconfigured"> {
  const provider = process.env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (!provider) return "unconfigured";
  if (provider !== "resend") throw new ApiError(503, "email_unconfigured", `EMAIL_PROVIDER "${provider}" isn't supported. Use resend.`);

  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  if (!apiKey || !from) throw new ApiError(503, "email_unconfigured", "Set RESEND_API_KEY and EMAIL_FROM to send email.");
  return deliver(message, { apiKey, from }, timeoutMs);
}

/** A sender saved for this site. Its own Resend key is used when there is one, otherwise the agency's. */
function siteSender(): { apiKey: string; from: string; replyTo?: string } | undefined {
  const config = currentSite()?.config;
  if (!config?.email) return;
  const own = config.secrets?.RESEND_API_KEY && workspaceEnv("RESEND_API_KEY");
  const shared = process.env.EMAIL_PROVIDER?.trim().toLowerCase() === "resend" ? process.env.RESEND_API_KEY?.trim() : undefined;
  const apiKey = own || shared;
  return apiKey ? { apiKey, ...config.email } : undefined;
}

/** Whether `sendSiteEmail` would try to send from the current site. */
export function siteEmailConfigured(): boolean {
  return Boolean(process.env.EMAIL_PROVIDER?.trim()) || siteSender() !== undefined;
}

/** Sends on behalf of the current site: its saved sender first, then the agency's. */
export async function sendSiteEmail(message: EmailMessage, timeoutMs = 10_000): Promise<"email" | "unconfigured"> {
  const sender = siteSender();
  if (!sender) return sendEmail(message, timeoutMs);
  return deliver({ ...message, replyTo: message.replyTo ?? sender.replyTo }, sender, timeoutMs);
}

async function deliver(message: EmailMessage, { apiKey, from }: { apiKey: string; from: string }, timeoutMs: number): Promise<"email"> {
  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.replyTo ? { reply_to: message.replyTo } : {})
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new EmailDeliveryError(`Resend request failed: ${(error as Error).message}`);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new EmailDeliveryError(`Resend answered ${response.status}: ${detail.slice(0, 200)}`);
  }
  return "email";
}
