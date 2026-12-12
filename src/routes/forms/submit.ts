import { getAuthSecret } from "../../services/auth/config.js";
import { limitRequest } from "../../services/request-limit.js";
import { isHosted } from "../../services/workspaces.js";
import { createHmac, randomUUID } from "node:crypto";
import { isCustomFormId } from "../../contracts/forms/index.js";
import { isHoneypotTripped, leadScore, validateSubmission, type FormSubmission } from "../../domains/forms/index.js";
import { ApiError, json, ok, readJsonBody, withApi } from "../../services/http.js";
import { createSystemRecord, getRecord } from "../../services/cms/service.js";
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
  } catch (error) {
    if (error instanceof ApiError && error.code === "submission_conflict") throw error;
    throw new ApiError(503, "forms_unavailable", "The submission could not be saved. Try again in a few minutes.");
  }
}

function assertRateLimit(email: string): void {
  if (!isHosted() && isRateLimited(email)) {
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

  async function save(email: string, values: Parameters<typeof createSystemRecord>[1]) {
    await limitRequest(request, "forms", email, 5);
    assertRateLimit(email);
    await storeSubmission(async () => {
      try {
        await createSystemRecord("form-submissions", { ...values, submissionId }, "not_published", id);
      } catch (error) {
        if (!supplied) throw error;
        const previous = await getRecord("form-submissions", id);
        if (previous.values.submissionId !== submissionId) {
          throw new ApiError(409, "submission_conflict", "Use a new submission key for changed answers.");
        }
      }
    });
    json(response, 201, { ok: true, data: { received: true, submissionId } });
  }

  if (isObject(body) && isCustomFormId(body.form)) {
    const submission = validateCustomSubmission(body);
    await save(submission.email, {
      form: submission.id,
      submittedBy: submission.name || "Form respondent",
      email: submission.email,
      customFields: submission.snapshot,
      submittedAt: new Date().toISOString()
    });
    return;
  }

  const result = validateSubmission(body);
  if (!result.ok) {
    const firstMessage = Object.values(result.errors)[0] ?? "Validation failed.";
    throw new ApiError(400, "validation_error", firstMessage, result.errors);
  }

  const { value } = result;

  await save(value.email, {
    submittedBy: value.name || "Newsletter subscriber",
    email: value.email,
    message: value.message ?? "",
    form: value.form,
    company: value.company ?? "",
    phone: value.phone ?? "",
    score: leadScore(value),
    consent: Boolean(value.consent),
    attachment: "",
    submittedAt: new Date().toISOString()
  });
}, "required", "forms");
