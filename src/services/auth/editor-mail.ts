import { EmailDeliveryError, sendEmail, type EmailMessage } from "../email.js";
import { emailAddress } from "../enquiry/validation.js";

// A verified-only Cloudflare account can deliver editor resets without
// disabling copyable invites or enabling unverified shopper mail.
function verifiedRecipients() {
  return (process.env.CMS_RECOVERY_VERIFIED_EMAILS ?? "").toLowerCase().split(",").map(x => x.trim()).filter(Boolean);
}

export function hasEditorDelivery() {
  return Boolean(process.env.EMAIL_PROVIDER?.trim() || (
    verifiedRecipients().length && process.env.CLOUDFLARE_EMAIL_API_TOKEN?.trim() &&
    /^[a-f0-9]{32}$/i.test(process.env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? "") && process.env.EMAIL_FROM?.trim()
  ));
}

export async function sendEditorReset(message: EmailMessage, timeoutMs: number) {
  if (process.env.EMAIL_PROVIDER?.trim()) return sendEmail(message, timeoutMs);
  const to = message.to.toLowerCase();
  if (!hasEditorDelivery() || !verifiedRecipients().includes(to)) return "unconfigured";
  const account = process.env.CLOUDFLARE_EMAIL_ACCOUNT_ID;
  const from = emailAddress(process.env.EMAIL_FROM?.trim());
  emailAddress(to);
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/email/sending/send`, {
    method: "POST", redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_EMAIL_API_TOKEN?.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, subject: message.subject, text: message.text, html: message.html })
  });
  const envelope = await response.json();
  const result = envelope?.result;
  const matches = (list: unknown) => Array.isArray(list) && list.some(item => typeof item === "string" && item.toLowerCase() === to);
  if (!response.ok || envelope?.success !== true || typeof result?.message_id !== "string" || !result.message_id ||
      matches(result.permanent_bounces) || matches(result.suppressed_recipients) ||
      !(matches(result.delivered) || matches(result.queued))) {
    throw new EmailDeliveryError("Editor recovery email was not accepted.");
  }
  return "email";
}
