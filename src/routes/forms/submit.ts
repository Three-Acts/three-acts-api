import { randomUUID } from "node:crypto";
import { isCustomFormId } from "../../contracts/forms/index.js";
import { isHoneypotTripped, leadScore, validateSubmission, type FormSubmission } from "../../domains/forms/index.js";
import { ApiError, json, ok, readJsonBody, withApi } from "../../services/http.js";
import { createSystemRecord, updateSystemRecord } from "../../services/cms/service.js";
import { validateCustomSubmission } from "../../services/forms/answers.js";
import { isObject } from "../../services/forms/definitions.js";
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

/** Provider failures can include the private row in SQL diagnostics. */
async function storeSubmission<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch {
    throw new ApiError(503, "forms_unavailable", "The submission could not be saved. Try again in a few minutes.");
  }
}

function assertRateLimit(email: string): void {
  if (isRateLimited(email)) {
    throw new ApiError(429, "rate_limited", "Too many submissions from this email address. Try again in a few minutes.");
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
 * - Success: writes `form-submissions` through the system write path
 *   (`createSystemRecord`/`updateSystemRecord`), which bypasses the
 *   collection's `readonly`-mode editor gating — this route is the site's own
 *   write path, not an editor. `submissionId` is `sub_<record id>`, stamped
 *   in a follow-up update since the id doesn't exist until the record is
 *   created.
 */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<unknown>(request);

  if (isObject(body) && isHoneypotTripped(body as Partial<FormSubmission>)) {
    ok(response, { received: true, submissionId: "" });
    return;
  }

  if (isObject(body) && isCustomFormId(body.form)) {
    const submission = validateCustomSubmission(body);
    assertRateLimit(submission.email);
    // Set the public receipt before storage so the accepted record is written once.
    const submissionId = `sub_${randomUUID()}`;
    await storeSubmission(() => createSystemRecord("form-submissions", {
      form: submission.id,
      submittedBy: submission.name || "Form respondent",
      email: submission.email,
      customFields: submission.snapshot,
      submittedAt: new Date().toISOString(),
      submissionId
    }));
    json(response, 201, { ok: true, data: { received: true, submissionId } });
    return;
  }

  const result = validateSubmission(body);
  if (!result.ok) {
    const firstMessage = Object.values(result.errors)[0] ?? "Validation failed.";
    throw new ApiError(400, "validation_error", firstMessage, result.errors);
  }

  const { value } = result;

  assertRateLimit(value.email);

  const submittedAt = new Date().toISOString();
  const created = await storeSubmission(() => createSystemRecord("form-submissions", {
    submittedBy: value.name || "Newsletter subscriber",
    email: value.email,
    message: value.message ?? "",
    form: value.form,
    company: value.company ?? "",
    phone: value.phone ?? "",
    score: leadScore(value),
    consent: Boolean(value.consent),
    attachment: "",
    submittedAt,
    submissionId: ""
  }));

  const submissionId = `sub_${created.id}`;
  await storeSubmission(() => updateSystemRecord("form-submissions", created.id, { submissionId }));

  json(response, 201, { ok: true, data: { received: true, submissionId } });
}, "required", "forms");
