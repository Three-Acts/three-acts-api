import { getAuthSecret } from "../../services/auth/config.js";
import { submissionPermissions } from "../../domains/forms/permissions.js";
import { inboxRule } from "../../services/forms/inbox-rules.js";
import { notifyRecipients, notifyResponder } from "../../services/forms/inbox.js";
import { limitOpenForms } from "../../services/forms/open-forms.js";
import { sharedReceipt } from "../../services/forms/shared-submissions.js";
import { limitRequest } from "../../services/request-limit.js";
import { typedTextProblem } from "../../services/typed-text.js";
import { isHosted, sharedCms } from "../../services/workspaces.js";
import { createHmac, randomUUID } from "node:crypto";
import { isCustomFormId } from "../../contracts/forms/index.js";
import { isCmsError } from "../../domains/cms-schema/index.js";
import { isHoneypotTripped, leadScore, validateSubmission, type FormSubmission } from "../../domains/forms/index.js";
import { ApiError, json, ok, readJsonBody, withApi } from "../../services/http.js";
import { createSystemRecord, getRecord } from "../../services/cms/service.js";
import { validateCustomSubmission } from "../../services/forms/answers.js";
import { isObject } from "../../services/forms/definitions.js";
import { acceptsInquiryBrief } from "../../services/forms/briefs.js";
import { siteKey } from "../../services/workspaces.js";

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_PER_WINDOW = 5;
const MAX_RATE_LIMIT_ENTRIES = 10_000;

// In-memory per-process rate limit: site and lowercased email -> submission
// timestamps still inside the current window. Resets on restart and isn't
// shared across serverless instances — fine as a light deterrent, not a
// hard guarantee. Module-level so it survives across requests handled by
// the same warm process/dev server.
const submissionTimestamps = new Map<string, number[]>();
let nextPrune = 0;

function isRateLimited(email: string): boolean {
  const key = `${siteKey()}:${email.toLowerCase()}`;
  const now = Date.now();
  if (now >= nextPrune) {
    for (const [candidate, timestamps] of submissionTimestamps) {
      if ((timestamps.at(-1) ?? 0) <= now - RATE_LIMIT_WINDOW_MS) submissionTimestamps.delete(candidate);
    }
    nextPrune = now + RATE_LIMIT_WINDOW_MS;
  }
  const recent = (submissionTimestamps.get(key) ?? []).filter((timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= RATE_LIMIT_MAX_PER_WINDOW) {
    submissionTimestamps.set(key, recent);
    return true;
  }

  recent.push(now);
  submissionTimestamps.delete(key);
  submissionTimestamps.set(key, recent);
  if (submissionTimestamps.size > MAX_RATE_LIMIT_ENTRIES) {
    const oldest = submissionTimestamps.keys().next().value;
    if (oldest) submissionTimestamps.delete(oldest);
  }
  return false;
}

const explained = new Set(["submission_conflict", "forms_not_installed"]);

/** The inputs a visitor types: the website's name for each, the stored key and what to call it. */
const typedFields = [
  ["name", "submittedBy", "name"], ["email", "email", "email address"], ["message", "message", "message"],
  ["company", "company", "company name"], ["phone", "phone", "phone number"]
] as const;

/** Provider failures can include the private row in SQL diagnostics. */
async function storeSubmission<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ApiError && explained.has(error.code)) throw error;
    throw new ApiError(503, "forms_unavailable", "The submission could not be saved. Try again in a few minutes.");
  }
}

function assertRateLimit(email: string): void {
  if (!isHosted() && email && isRateLimited(email)) {
    throw new ApiError(429, "rate_limited", "Too many submissions from this email address. Try again in a few minutes.");
  }
}

/** Both a retry after publication and a concurrent insert must match the exact stored receipt. */
async function hasReceipt(id: string, submissionId: string): Promise<boolean> {
  // A visitor can't read a shared inbox. The database compares the receipt itself.
  if (sharedCms()) {
    const receipt = await sharedReceipt(id, submissionId);
    if (receipt === "conflict") throw new ApiError(409, "submission_conflict", "Use a new submission key for changed answers.");
    return receipt === "duplicate";
  }
  try {
    const previous = await getRecord("form-submissions", id);
    if (previous.values.submissionId !== submissionId) {
      throw new ApiError(409, "submission_conflict", "Use a new submission key for changed answers.");
    }
    return true;
  } catch (error) {
    if (isCmsError(error) && error.code === "not_found") return false;
    throw error;
  }
}

/**
 * POST /api/forms/submit — the site's single public forms endpoint (contact
 * page, footer newsletter signup, wholesale/inquiry page). Replaces the
 * retired `/api/contact`.
 *
 * - Honeypot (`website` filled in): responds like a normal success —
 *   `{ received: true, submissionId: "" }`, 200 — without validating or
 *   storing anything, so a bot never learns it was caught.
 * - Validation failure: 400 `validation_error`, `error.message` is the first
 *   field error, `error.details` carries the full `Record<field, message>`
 *   map from `validateSubmission` for a client to show inline.
 * - Rate limit: more than 5 submissions from the same email within a rolling
 *   10-minute window -> 429 `rate_limited`.
 * - A site in the shared database also accepts custom forms with no stored
 *   definition, under tighter limits (see `services/forms/open-forms.ts`).
 * - A client-generated UUID identifies one submission. The database primary
 *   key arbitrates concurrent retries. The receipt binds the original body.
 */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<unknown>(request);
  if (isObject(body) && isHoneypotTripped(body as Partial<FormSubmission>)) {
    ok(response, { received: true, submissionId: "" });
    return;
  }
  const supplied = request.headers?.["idempotency-key"];
  if (supplied !== undefined && (typeof supplied !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(supplied))) {
    throw new ApiError(400, "invalid_key", "Use a UUID v4 for the submission key.");
  }
  const id = supplied?.toLowerCase() ?? randomUUID();
  const submissionId = supplied ? "sub_" + createHmac("sha256", getAuthSecret())
    .update(JSON.stringify([siteKey(), id, body])).digest("hex").slice(0, 32) : `sub_${id}`;

  const received = () => json(response, 201, { ok: true, data: { received: true, submissionId } });

  // Check for a lost receipt before validating against today's definition. Apply the
  // address and site limits here, charging the email budget only for new submissions.
  if (supplied) {
    await limitRequest(request, "forms-receipts", undefined, RATE_LIMIT_MAX_PER_WINDOW);
    if (await storeSubmission(() => hasReceipt(id, submissionId))) return received();
  }

  async function save(email: string, values: Parameters<typeof createSystemRecord>[1], options: { briefData?: string; open?: boolean } = {}) {
    // The database refuses these, which would read as an outage to try again later.
    for (const [field, key, label] of typedFields) {
      if (typedTextProblem(String(values[key] ?? ""))) {
        const message = `The ${label} has characters that can't be used. Type it again.`;
        throw new ApiError(400, "validation_error", message, { [field]: message });
      }
    }
    if (options.open) await limitOpenForms(request);
    await limitRequest(request, "forms", email, 5);
    assertRateLimit(email);
    const rule = inboxRule(values.form);
    const created = await storeSubmission(async () => {
      try {
        await createSystemRecord("form-submissions", { ...values, submissionId, unread: rule ? "yes" : "" }, "not_published", id, options.briefData);
        return true;
      } catch (error) {
        if (!supplied || !(await hasReceipt(id, submissionId))) throw error;
        return false;
      }
    });
    if (created && rule?.recipient) await notifyResponder(rule.recipient, id);
    if (created && rule?.recipients) await notifyRecipients(rule.recipients, id, values);
    received();
  }

  if (isObject(body) && body.brief !== undefined && (body.form !== "inquiry" || !acceptsInquiryBrief())) {
    const brief = "This form cannot accept a project brief. Remove the file to send the enquiry.";
    throw new ApiError(400, "validation_error", brief, { brief });
  }
  if (isObject(body) && isCustomFormId(body.form)) {
    const submission = await validateCustomSubmission(body);
    await save(submission.email ?? "", {
      form: submission.id,
      formRevision: submission.revision,
      submittedBy: submission.name || "Form respondent",
      email: submission.email ?? "",
      customFields: submission.snapshot,
      submittedAt: new Date().toISOString()
    }, { open: submission.open });
    return;
  }

  const result = validateSubmission(body);
  if (!result.ok) {
    const firstMessage = Object.values(result.errors)[0] ?? "Validation failed.";
    throw new ApiError(400, "validation_error", firstMessage, result.errors);
  }

  const { value } = result;

  await save(value.email, {
    submittedBy: value.name || "Newsletter signup request",
    email: value.email,
    message: value.message ?? "",
    form: value.form,
    company: value.company ?? "",
    phone: value.phone ?? "",
    score: leadScore(value),
    consent: value.formRevision ? null : Boolean(value.consent),
    formRevision: value.formRevision ?? "",
    ...submissionPermissions(value.form, value.formRevision, value.consent),
    attachment: "",
    briefName: value.brief?.name ?? "",
    submittedAt: new Date().toISOString()
  }, { briefData: value.brief?.data });
}, "required", "forms");
