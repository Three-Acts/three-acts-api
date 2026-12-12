import { ApiError } from "./http.js";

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
 */
export async function sendEmail(message: EmailMessage, timeoutMs = 10_000): Promise<"email" | "unconfigured"> {
  const provider = process.env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (!provider) return "unconfigured";
  if (provider !== "resend") throw new ApiError(503, "email_unconfigured", `EMAIL_PROVIDER "${provider}" isn't supported. Use resend.`);

  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  if (!apiKey || !from) throw new ApiError(503, "email_unconfigured", "Set RESEND_API_KEY and EMAIL_FROM to send email.");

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
