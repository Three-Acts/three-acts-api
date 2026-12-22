import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { collectionRegistry, type CustomerDataReview, type ImportPeopleResult, type InvitePeopleResult, type SitePerson, type SitePersonActionResult } from "../../domains/cms-schema/index.js";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import people from "../../routes/cms/people.js";
import person from "../../routes/cms/people/[...path].js";
import account from "../../routes/auth/account.js";
import passwordReset from "../../routes/auth/password-reset.js";
import type { ApiHandler, ApiResponse } from "../http.js";
import { signIn, signUp } from "../auth/service.js";
import { MemoryIdentityStore, getIdentityStore, setIdentityStoreForTests } from "../auth/identity-store.js";
import { signAccountLink } from "../auth/account-links.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { findRecords } from "../cms/service.js";
import { siteKey } from "../workspaces.js";
import { accountEmailMessage } from "./service.js";

const SECRET = "people-test-secret";
const ENV_KEYS = ["AUTH_SECRET", "CMS_AUTH_MODE", "CMS_EDITORS", "SHOP_OPEN_PASSWORDS", "PUBLISH_TOKEN", "EMAIL_PROVIDER", "VERCEL_ENV", "NODE_ENV", "AGENCY_STORE", "PLATFORM_FEATURES", "CMS_ADMINS", "FORM_RESPONDERS"] as const;

type Result<T> = { status: number | undefined; body?: ApiResponse<T> };

async function call<T>(handler: ApiHandler, input: { method?: string; path?: string; token?: string; workspace?: string; body?: unknown } = {}): Promise<Result<T>> {
  let status: number | undefined;
  let body: ApiResponse<T> | undefined;
  const response = {
    setHeader() {
      return this;
    },
    status(code: number) {
      status = code;
      return this;
    },
    json(value: ApiResponse<T>) {
      body = structuredClone(value);
      return this;
    },
    end() {
      return this;
    }
  };
  await handler({
    method: input.method ?? "GET",
    headers: { authorization: input.token ? `Bearer ${input.token}` : undefined, "x-workspace": input.workspace },
    query: input.path === undefined ? {} : { path: input.path.split("/").filter(Boolean) },
    body: input.body
  } as unknown as VercelRequest, response as unknown as VercelResponse);
  return { status, body };
}

function data<T>(result: Result<T>): T {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body?.ok, JSON.stringify(result.body));
  return result.body.data;
}

function refused(result: Result<unknown>, status: number, code?: string) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body && !result.body.ok);
  if (code) assert.equal(result.body.error.code, code);
}

async function setup(t: TestContext): Promise<{ editor: string }> {
  const original = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.AUTH_SECRET = SECRET;
  process.env.CMS_AUTH_MODE = "open";
  process.env.SHOP_OPEN_PASSWORDS = "false";
  for (const key of ["CMS_EDITORS", "PUBLISH_TOKEN", "EMAIL_PROVIDER", "VERCEL_ENV"] as const) delete process.env[key];
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  setIdentityStoreForTests(new MemoryIdentityStore());
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    setDataStoreForTests(undefined);
    setIdentityStoreForTests(undefined);
  });
  const editor = await signIn({ email: "editor@example.com", password: "anything-at-all", scope: "cms" });
  return { editor: editor.token };
}

const PASSWORD = "correct-horse-battery";

test("people lists each account with its customer's name and a status", async (t) => {
  const { editor } = await setup(t);
  const nia = await signUp({ name: "Nia Roast", email: "nia@example.com", password: PASSWORD });
  await getIdentityStore().create({ email: "sam@example.com", passwordHash: null, customerId: "customer-0001", source: "invited" });

  const list = data<SitePerson[]>(await call(people, { token: editor }));
  assert.equal(list.length, 2);
  const [sam, niaPerson] = list;
  assert.equal(sam.email, "sam@example.com");
  assert.equal(sam.status, "invited");
  assert.equal(sam.signInMethod, null);
  assert.equal(sam.source, "invited");
  assert.equal(sam.name, "Kloof Street Studio", "the name comes from the customer record");
  assert.equal(niaPerson.name, "Nia Roast");
  assert.equal(niaPerson.status, "active");
  assert.equal(niaPerson.signInMethod, "password");
  assert.equal(niaPerson.customerId, nia.user.customerId);
  assert.equal(JSON.stringify(list).includes("passwordHash"), false, "password hashes never leave the API");
});

test("a disabled account can't sign in or keep using its session, and enabling restores it", async (t) => {
  const { editor } = await setup(t);
  const session = await signUp({ name: "Nia Roast", email: "nia@example.com", password: PASSWORD });
  const [identity] = await getIdentityStore().list();

  data(await call(account, { token: session.token }));
  const disabled = data<SitePersonActionResult>(await call(person, { method: "POST", path: `${identity.id}/disable`, token: editor }));
  assert.equal(disabled.person.status, "disabled");

  refused(await call(account, { token: session.token }), 401, "unauthorized");
  await assert.rejects(signIn({ email: "nia@example.com", password: PASSWORD }), { code: "forbidden" });
  await assert.rejects(signIn({ email: "nia@example.com", password: "wrong-password" }), { code: "unauthorized" });
  refused(await call(person, { method: "POST", path: `${identity.id}/disable`, token: editor }), 400, "validation");

  const enabled = data<SitePersonActionResult>(await call(person, { method: "POST", path: `${identity.id}/enable`, token: editor }));
  assert.equal(enabled.person.status, "active");
  refused(await call(account, { token: session.token }), 401, "unauthorized");
  const again = await signIn({ email: "nia@example.com", password: PASSWORD });
  assert.ok(again.token);
  const after = data<SitePerson>(await call(person, { path: identity.id, token: editor }));
  assert.ok(after.lastSignedInAt, "signing in stamps the account");
  assert.deepEqual(after.accessHistory?.map((event) => event.disabled), [false, true]);
  for (const change of after.accessHistory ?? []) {
    assert.deepEqual(Object.keys(change).sort(), ["changedAt", "disabled"]);
    assert.ok(Number.isFinite(Date.parse(change.changedAt)));
  }
  assert.equal(data<SitePerson[]>(await call(people, { token: editor }))[0].accessHistory, undefined);
  refused(await call(person, { path: identity.id, token: again.token }), 401, "unauthorized");
});

test("access history keeps only the latest 50 changes and is removed with the account", async (t) => {
  const { editor } = await setup(t);
  const store = getIdentityStore();
  const { id } = await store.create({ email: "nia@example.com", passwordHash: null, customerId: "customer-0001" });
  for (let i = 0; i < 52; i++) {
    await store.update(id, { disabledAt: i % 2 ? null : new Date(2026, 0, i + 1).toISOString() });
  }
  const account = data<SitePerson>(await call(person, { path: id, token: editor }));
  assert.equal(account.accessHistory?.length, 50);
  assert.equal(account.accessHistory?.[49].changedAt, new Date(2026, 0, 3).toISOString());
  data(await call(person, { method: "DELETE", path: id, token: editor }));
  refused(await call(person, { path: id, token: editor }), 404);
  const fresh = await store.create({ email: "nia@example.com", passwordHash: null, customerId: "customer-0001" });
  assert.deepEqual(data<SitePerson>(await call(person, { path: fresh.id, token: editor })).accessHistory, []);
});

test("a reset email is never handed to the editor, and its link sets a password once", async (t) => {
  const { editor } = await setup(t);
  await signUp({ name: "Nia Roast", email: "nia@example.com", password: PASSWORD });
  const [identity] = await getIdentityStore().list();

  const result = data<SitePersonActionResult>(await call(person, { method: "POST", path: `${identity.id}/password-reset`, token: editor }));
  assert.equal(result.delivery, "none", "without an email provider nothing is sent");
  assert.equal(JSON.stringify(result).includes("token"), false);
  refused(await call(person, { method: "POST", path: `${identity.id}/invite`, token: editor }), 400, "validation");

  const { token } = signAccountLink(identity, "password-reset", siteKey(), SECRET);
  const previous = await signIn({ email: identity.email, password: PASSWORD });
  const complete = () => call(passwordReset, { method: "POST", body: { token, password: "a-new-password" } });
  const results = await Promise.all([complete(), complete()]);
  assert.deepEqual(results.map((value) => value.status).sort(), [200, 400]);
  refused(await call(account, { token: previous.token }), 401, "unauthorized");
  assert.ok(await signIn({ email: "nia@example.com", password: "a-new-password" }));
  await assert.rejects(signIn({ email: "nia@example.com", password: PASSWORD }), { code: "unauthorized" });
  refused(await call(passwordReset, { method: "POST", body: { token, password: "another-password" } }), 400, "invalid_link");
  refused(await call(passwordReset, { method: "POST", body: { token: `${token}x`, password: "another-password" } }), 400, "invalid_link");

  const expired = signAccountLink((await getIdentityStore().list())[0], "password-reset", siteKey(), SECRET, Date.now() - 2 * 60 * 60 * 1000);
  refused(await call(passwordReset, { method: "POST", body: { token: expired.token, password: "another-password" } }), 400, "invalid_link");
});

test("an invited account sets its first password from the invite link", async (t) => {
  const { editor } = await setup(t);
  const invited = await getIdentityStore().create({ email: "sam@example.com", passwordHash: null, customerId: "customer-0001", source: "invited" });

  refused(await call(person, { method: "POST", path: `${invited.id}/password-reset`, token: editor }), 400, "validation");
  assert.equal(data<SitePersonActionResult>(await call(person, { method: "POST", path: `${invited.id}/invite`, token: editor })).delivery, "none");

  const { token } = signAccountLink(invited, "invite", siteKey(), SECRET);
  data(await call(passwordReset, { method: "POST", body: { token, password: "first-password" } }));
  assert.equal(data<SitePerson>(await call(person, { path: invited.id, token: editor })).status, "active");
  assert.ok(await signIn({ email: "sam@example.com", password: "first-password" }));
});

test("deleting a person removes the account but keeps the customer record", async (t) => {
  const { editor } = await setup(t);
  const session = await signUp({ name: "Nia Roast", email: "nia@example.com", password: PASSWORD });
  const [identity] = await getIdentityStore().list();

  assert.deepEqual(data(await call(person, { method: "DELETE", path: identity.id, token: editor })), { deleted: true });
  refused(await call(person, { path: identity.id, token: editor }), 404, "not_found");
  refused(await call(person, { method: "DELETE", path: identity.id, token: editor }), 404, "not_found");
  refused(await call(account, { token: session.token }), 401);
  assert.equal((await findRecords("customers", (record) => record.id === session.user.customerId)).length, 1);
  const replacement = await getIdentityStore().create({ email: identity.email, customerId: identity.customerId, passwordHash: null });
  assert.notEqual(replacement.sessionVersion, identity.sessionVersion);
  refused(await call(account, { token: session.token }), 401);
  const { token } = signAccountLink(replacement, "invite", siteKey(), SECRET);
  data(await call(passwordReset, { method: "POST", body: { token, password: "replacement-password" } }));
  refused(await call(account, { token: session.token }), 401);
  assert.ok(await signIn({ email: identity.email, password: "replacement-password" }));
});

test("unknown people routes and actions are refused", async (t) => {
  const { editor } = await setup(t);
  await signUp({ name: "Nia Roast", email: "nia@example.com", password: PASSWORD });
  const [identity] = await getIdentityStore().list();

  refused(await call(person, { method: "POST", path: `${identity.id}/promote`, token: editor }), 404);
  refused(await call(person, { method: "GET", path: `${identity.id}/disable`, token: editor }), 405);
  refused(await call(person, { method: "POST", path: identity.id, token: editor }), 405);
  refused(await call(person, { path: "", token: editor }), 404);
});

test("account emails say what the link does and when it stops working", () => {
  const reset = accountEmailMessage("password-reset", "Cedar House", "https://cedar.example/account/password?token=abc");
  assert.equal(reset.subject, "Reset your Cedar House password");
  assert.match(reset.text, /expires in an hour/);
  assert.match(reset.html, /href="https:\/\/cedar\.example\/account\/password\?token=abc"/);
  const invite = accountEmailMessage("invite", "Cedar & Co", "https://cedar.example/account/password?token=abc");
  assert.equal(invite.subject, "Set up your Cedar & Co account");
  assert.match(invite.html, /Cedar &amp; Co/);
  assert.match(invite.text, /expires in 7 days/);
});

test("an import adds new people as Invited with no password, keeps their joined date and skips emails already on the site", async (t) => {
  const { editor } = await setup(t);
  await signUp({ name: "Nia Roast", email: "nia@example.com", password: PASSWORD });

  const result = data<ImportPeopleResult>(await call(person, {
    method: "POST",
    path: "import",
    token: editor,
    body: {
      people: [
        { name: "Sam Dube", email: "Sam@Example.com", phone: "+27 21 555 0101", joinedAt: "2024-05-01T08:00:00.000Z" },
        { name: "Nia again", email: "nia@example.com" },
        { name: "Sam twice", email: "sam@example.com" }
      ]
    }
  }));
  assert.equal(result.skipped, 2, "an existing account and a repeat in the file");
  assert.equal(result.people.length, 1);
  const [sam] = result.people;
  assert.equal(sam.email, "sam@example.com");
  assert.equal(sam.name, "Sam Dube");
  assert.equal(sam.status, "invited");
  assert.equal(sam.source, "imported");
  assert.equal(sam.createdAt, "2024-05-01T08:00:00.000Z");
  const identity = await getIdentityStore().findByEmail("sam@example.com");
  assert.equal(identity?.passwordHash, null, "passwords are never imported");
  const [customer] = await findRecords("customers", (record) => record.id === identity?.customerId);
  assert.equal(customer.values.phone, "+27 21 555 0101");

  refused(await call(person, { method: "POST", path: "import", token: editor, body: { people: [{ name: "Bad", email: "not-an-email" }] } }), 400, "validation");
  refused(await call(person, { method: "POST", path: "import", token: editor, body: { people: [{ name: "Odd", email: 42 }] } }), 400, "validation");
  refused(await call(person, { method: "POST", path: "import", token: editor, body: { people: [{ name: "Later", email: "later@example.com", joinedAt: "2999-01-01" }] } }), 400, "validation");
  refused(await call(person, { method: "POST", path: "import", token: editor, body: { people: [{ name: "Old", email: "old@example.com", joinedAt: "0000-01-01" }] } }), 400, "validation");

  // A customer without an account (a guest checkout, or an import that stopped part-way) gets one.
  const guestsBefore = (await findRecords("customers", () => true)).length;
  const identities = await getIdentityStore().list();
  const [guest] = await findRecords("customers", (record) => !identities.some((identity) => identity.email.toLowerCase() === String(record.values.email).toLowerCase()));
  const guestEmail = String(guest.values.email).toLowerCase();
  const linked = data<ImportPeopleResult>(await call(person, { method: "POST", path: "import", token: editor, body: { people: [{ name: "Guest", email: guestEmail.toUpperCase() }] } }));
  assert.equal(linked.people.length, 1);
  assert.equal(linked.skipped, 0);
  assert.equal((await getIdentityStore().findByEmail(guestEmail))?.customerId, guest.id);
  assert.equal((await findRecords("customers", () => true)).length, guestsBefore, "no second customer record");

  // Without an email provider nothing is sent, and that's said.
  const invites = data<InvitePeopleResult>(await call(person, { method: "POST", path: "invite", token: editor, body: { ids: [sam.id] } }));
  assert.deepEqual(invites, { sent: 0, delivery: "none" });
});

test("a retained-data review checks current sign-in and exact matches without changing records", async (t) => {
  const { editor } = await setup(t);
  const email = "nia@example.com";
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  const session = await signUp({ name: "Nia Roast", email, password: PASSWORD, marketingOptIn: true });
  const [identity] = await getIdentityStore().list();
  const { customerId } = identity;
  const forms = collectionRegistry.find(({ id }) => id === "form-submissions")!;
  const orders = collectionRegistry.find(({ id }) => id === "orders")!;
  const [submission] = await store.insertRecords(forms, [
    { id: "match", publishStatus: "published", values: { email: " NIA@example.com ", form: "contact", message: "sensitive", attachment: "private-file", replyConsent: "no" } },
    { id: "unrelated", publishStatus: "published", values: { email: "other@example.com", message: email } }
  ]);
  await store.insertRecords(orders, [
    { id: "verified", publishStatus: "published", values: { customerEmail: "other@example.com", shopCustomerId: customerId, total: 300 } },
    { id: "legacy", publishStatus: "published", values: { customerEmail: email } },
    { id: "someone-else", publishStatus: "published", values: { customerEmail: email, shopCustomerId: "elsewhere" } }
  ]);
  const snapshot = () => Promise.all(["customers", "form-submissions", "orders"].map((key) => findRecords(key, () => true)));
  const before = await snapshot();
  const read = (body: unknown = { email, customerId }, token = editor) => call<CustomerDataReview>(person, { method: "POST", path: "data-review", token, body });
  refused(await read({}, session.token), 401);
  refused(await read({ email: "nia" }), 400);
  refused(await read({ email: "ia@example.com" }), 404);
  refused(await read({ email, customerId: "different" }), 409);
  refused(await read(), 400, "validation");
  data(await call(person, { method: "POST", path: `${identity.id}/disable`, token: editor }));
  refused(await call(account, { token: session.token }), 401);
  delete process.env.CMS_ADMINS;
  delete process.env.FORM_RESPONDERS;
  assert.equal(data(await read()).submissions, null, "do not leak inbox metadata without access");
  process.env.CMS_ADMINS = "editor@example.com";
  const disabled = data(await read());
  assert.equal(disabled.disabledAccountId, identity.id);
  assert.equal(disabled.profile.fields.find((field) => field.label === "Marketing opt-in")?.value, "Yes");
  assert.deepEqual(disabled.submissions?.map((entry) => entry.id), ["match"]);
  assert.equal(disabled.submissions?.[0].form, "Contact");
  assert.ok(disabled.submissions?.[0].fields.includes("Reply consent choice"));
  assert.ok(disabled.submissions?.[0].fields.includes("Attachment"));
  assert.deepEqual(disabled.orders?.map((entry) => entry.id), ["legacy", "verified"]);
  assert.doesNotMatch(JSON.stringify(disabled), /sensitive|private-file|passwordHash|total|other@example/);

  data(await call(person, { method: "DELETE", path: identity.id, token: editor }));
  assert.deepEqual(data(await read({ email: "NIA@example.com" })), { ...disabled, disabledAccountId: null });
  assert.deepEqual(await snapshot(), before);
  await store.updateRecord(forms, { ...submission, values: { ...submission.values, message: "revised" } });
  const changed = data(await read());
  assert.deepEqual(changed.submissions?.[0].fields, disabled.submissions?.[0].fields);
  assert.notEqual(changed.submissions?.[0].modifiedAt, disabled.submissions?.[0].modifiedAt);
  process.env.PLATFORM_FEATURES = "auth";
  const partial = data(await read());
  assert.equal(partial.submissions, null);
  assert.equal(partial.orders, null);
  await getIdentityStore().create({ customerId, email, passwordHash: null });
  refused(await read(), 400, "validation");
});

test("a CMS member without operator access cannot look up customer data by email", async (t) => {
  await setup(t);
  process.env.AGENCY_STORE = "memory";
  setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
  t.after(() => setAgencyStoreForTests(undefined));
  const { id: sub, name, email } = SAMPLE_PEOPLE.daniel;
  const token = signSessionToken({ sub, name, email, scope: "cms" }, SECRET).token;
  refused(await call(person, { method: "POST", path: "data-review", workspace: "cedar-house", token, body: { email: "nia@example.com" } }), 403, "forbidden");
});
