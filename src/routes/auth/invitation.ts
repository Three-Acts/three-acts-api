import { limitRequest } from "../../services/request-limit.js";
import {
  acceptInvitation,
  assertInvitationUsable,
  findPersonByEmail,
  invitationPreviewView,
  notFound,
  type AgencyDocument,
  type Command,
  type Invitation
} from "../../domains/agency/index.js";
import type { Session } from "../../domains/auth/index.js";
import { hashPassword, verifyPassword } from "../../domains/auth/server/index.js";
import { issueSession } from "../../services/auth/sessions.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { agencyEnabled } from "../../services/workspaces.js";
import { findInvitationByToken, loadAgency, mutateAgency } from "../../services/agency/service.js";

type InvitationBody = { token?: unknown; action?: unknown; name?: unknown; password?: unknown };

const MIN_PASSWORD = 8;

function verifiedInvitation(doc: AgencyDocument, token: unknown): Invitation {
  const invitation = findInvitationByToken(doc, token);
  if (!invitation) throw new ApiError(404, "invitation_not_found", "This invitation was revoked, replaced by a newer email, or already used.");
  // Expired, or the person who sent it can no longer invite: the same refusal accepting would give.
  assertInvitationUsable(doc, invitation, new Date().toISOString());
  return invitation;
}

/** The link that was opened must still be the current one when the write lands (a resend replaces it). */
const acceptCurrentLink = (nonce: string, verifiedHash?: string): Command<Parameters<typeof acceptInvitation>[2], ReturnType<typeof acceptInvitation>> =>
  (doc, context, input) => {
    const invitation = doc.invitations.find(({ id }) => id === input.invitationId);
    if (!invitation || invitation.nonce !== nonce) throw notFound("This invitation was revoked, replaced by a newer email, or already used.");
    if (verifiedHash && verifiedHash !== findPersonByEmail(doc, invitation.email)?.passwordHash) {
      throw new ApiError(401, "invalid_password", "Your password changed. Enter your current password.", { field: "password" });
    }
    return acceptInvitation(doc, context, input);
  };

/**
 * POST /api/auth/invitation  body { token, action: "preview" | "accept", name?, password? }
 *
 * The token comes from the link's fragment, so it never reaches a log. A new
 * account chooses a name and password; an email that already has a password
 * must enter it, because the person who sent the invitation can open the
 * link too. Accepting signs the person in.
 */
export default withApi(["POST"], async (request, response) => {
  if (!agencyEnabled()) throw new ApiError(404, "agency_unavailable", "Invitations need the agency store.");
  const body = readJsonBody<InvitationBody>(request);
  const { doc } = await loadAgency({ fresh: true });
  const invitation = verifiedInvitation(doc, body.token);

  if (body.action === "preview") {
    ok(response, invitationPreviewView(doc, invitation));
    return;
  }
  if (body.action !== "accept") throw new ApiError(400, "invalid_action", "Send action preview or accept.");

  await limitRequest(request, "invitation", invitation.email, 15, { agency: true });
  const password = typeof body.password === "string" ? body.password : "";
  const existing = findPersonByEmail(doc, invitation.email);
  let input: Parameters<typeof acceptInvitation>[2];
  if (existing?.passwordHash) {
    if (!password || !(await verifyPassword(password, existing.passwordHash))) {
      throw new ApiError(401, "invalid_password", "That password doesn't match this email.", { field: "password" });
    }
    input = { invitationId: invitation.id, passwordVerified: true };
  } else {
    if (password.length < MIN_PASSWORD) {
      throw new ApiError(422, "invalid", `Use at least ${MIN_PASSWORD} characters.`, { field: "password" });
    }
    input = { invitationId: invitation.id, name: body.name, passwordHash: await hashPassword(password) };
  }

  const { result: person } = await mutateAgency(acceptCurrentLink(invitation.nonce, existing?.passwordHash), "invitation", input);
  const session: Session = issueSession({ id: person.id, email: person.email, name: person.name, scope: "cms", sessionVersion: person.sessionVersion });
  ok(response, session);
});
