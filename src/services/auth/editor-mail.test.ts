import { test } from "node:test";
import assert from "node:assert/strict";
import { hasEditorDelivery, sendEditorReset } from "./editor-mail.js";
import { EmailDeliveryError, sendEmail } from "../email.js";

test("verified Cloudflare recovery is opt-in and independent of invitations", async t => {
  const env = { ...process.env };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; process.env = env; });
  delete process.env.EMAIL_PROVIDER;
  delete process.env.CMS_RECOVERY_VERIFIED_EMAILS;
  assert.equal(hasEditorDelivery(), false);
  const msg = { to: "owner@company.test", subject: "Reset", text: "reset", html: "<p>reset</p>" };
  Object.assign(process.env, {
    CMS_RECOVERY_VERIFIED_EMAILS: " Owner@Company.Test ", CLOUDFLARE_EMAIL_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_EMAIL_API_TOKEN: "fixture", EMAIL_FROM: "mail@company.test"
  });
  assert.ok(hasEditorDelivery());
  let sent = 0;
  let suppressed = false;
  globalThis.fetch = async (url, init) => {
    sent++;
    assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + "a".repeat(32) + "/email/sending/send");
    assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)), { ...msg, from: "mail@company.test" });
    return Response.json({ success: true, result: { message_id: "example", queued: [msg.to], suppressed_recipients: suppressed ? [msg.to] : [] } });
  };
  assert.equal(await sendEmail(msg), "unconfigured");
  assert.equal(await sendEditorReset({ ...msg, to: "other@company.test" }, 500), "unconfigured");
  assert.equal(sent, 0);
  assert.equal(await sendEditorReset(msg, 500), "email");
  suppressed = true;
  await assert.rejects(sendEditorReset(msg, 500), EmailDeliveryError);
  assert.equal(sent, 2);
});
