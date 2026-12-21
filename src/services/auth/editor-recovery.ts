import { findPerson, findPersonByEmail, type AgencyDocument, type Command } from "../../domains/agency/index.js";
import { hashPassword } from "../../domains/auth/server/index.js";
import { cmsOrigin, loadAgency, mutateAgency } from "../agency/service.js";
import { escapeHtml } from "../email.js";
import { sendEditorReset } from "./editor-mail.js";
import { ApiError } from "../http.js";
import { linkMatchesPassword, readAccountLink, signAccountLink } from "./account-links.js";
import { getAuthSecret } from "./config.js";

// The agency credential is independent of both a site account and an invitation.
const realm = "agency";
const signingKey = () => `editor-recovery:${getAuthSecret()}`;
const invalid = () => new ApiError(400, "invalid_link", "This link has expired or was already used. Request another link.");

export async function requestEditorReset(email: unknown): Promise<void> {
  const origin = cmsOrigin();
  const secret = signingKey();
  const { doc } = await loadAgency({ fresh: true });
  const address = typeof email === "string" ? email.trim().toLowerCase() : "";
  const person = findPersonByEmail(doc, address);
  // Budget delivery inside a fixed response window for all addresses. Await it
  // here so a serverless host cannot suspend the request before mail is sent.
  const delay = new Promise<void>((resolve) => setTimeout(resolve, 3000));
  if (person?.passwordHash) {
    const { token } = signAccountLink({ id: person.id, sessionVersion: person.sessionVersion, passwordHash: person.passwordHash }, "password-reset", realm, secret);
    const url = `${origin}/editor-password#token=${encodeURIComponent(token)}`;
    const note = "This link works once and expires in an hour. If you didn’t request it, ignore this email.";
    try {
      await sendEditorReset({
        to: person.email,
        subject: "Reset your editor password",
        text: `Choose a new editor password: ${url}\n\n${note}`,
        html: `<p><a href="${escapeHtml(url)}">Choose a new editor password</a></p><p>${note}</p>`
      }, 2800);
    } catch {
      // Never log the provider's response. It may contain the reset URL.
      console.warn("[auth] Editor recovery delivery failed.");
    }
  }
  await delay;
}

function recipient(doc: AgencyDocument, token: string) {
  const link = readAccountLink(token, realm, signingKey());
  if (link?.purpose !== "password-reset") throw invalid();
  const person = findPerson(doc, link.identityId);
  if (!person?.passwordHash || !linkMatchesPassword(link.fingerprint, person.passwordHash, person.sessionVersion)) throw invalid();
  return person;
}

const replacePassword: Command<{ token: string; hash: string }, void> = (doc, context, { token, hash }) => {
  // Re-evaluate expiry and password on each compare-and-swap retry.
  const person = recipient(doc, token);
  person.passwordHash = hash;
  person.sessionVersion = context.newNonce();
};

export async function resetEditorPassword(token: unknown, password: unknown) {
  if (!token || typeof token !== "string") throw invalid();
  if (typeof password !== "string" || password.length < 8) throw new ApiError(422, "invalid", "Use at least 8 characters.");
  const { doc } = await loadAgency({ fresh: true });
  const person = recipient(doc, token);
  await mutateAgency(replacePassword, person.id, { token, hash: await hashPassword(password) });
  return { updated: true, editorId: person.id };
}
