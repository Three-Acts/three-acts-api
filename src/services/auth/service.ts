import { requireFeature } from "../features.js";
import { timingSafeEqual } from "node:crypto";
import { CmsError, collectionRegistry, type CmsRecordValue } from "../../domains/cms-schema/index.js";
import type { AuthScope, AuthUser, Session, SignInRequest, SignUpInput, UpdateAccountRequest } from "../../domains/auth/index.js";
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from "../../domains/auth/server/index.js";
import { toCustomer, type Customer } from "../../domains/ecommerce/index.js";
import { createSystemRecord, findRecords, getRecord, updateSystemRecord } from "../cms/service.js";
import { getDataStore } from "../cms/resolve-store.js";
import { getAuthSecret, getCmsAuthMode, getCmsEditors, shopOpenPasswords } from "./config.js";
import { getIdentityStore } from "./identity-store.js";
import { canSignIn, findPersonByEmail } from "../../domains/agency/index.js";
import { agencyEnabled, editorWorkspaces, isHosted, requireWorkspace, workspacesEnabled } from "../workspaces.js";
import { agencyStoreKind, loadAgency, touchPerson } from "../agency/service.js";
import { withProjectShopData, sharedShopBinding } from "../shop/project-shop.js";
import { issueSession } from "./sessions.js";
import { typedTextProblem } from "../typed-text.js";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function unauthorized(): CmsError {
  return new CmsError("unauthorized", "Incorrect email or password.");
}

type ValidatedSignUp = { name: string; email: string; password: string; marketingOptIn: boolean };

function validateSignUpInput(input: SignUpInput): ValidatedSignUp {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 200) {
    throw new CmsError("validation", "name must be between 1 and 200 characters.");
  }
  if (typedTextProblem(name)) throw new CmsError("validation", "name has characters that can't be used. Type it again.");

  const email = normalizeEmail(input?.email);
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email) || typedTextProblem(email)) {
    throw new CmsError("validation", "email must be a valid email address.");
  }

  const password = typeof input?.password === "string" ? input.password : "";
  if (password.length < 8) {
    throw new CmsError("validation", "password must be at least 8 characters.");
  }

  return { name, email, password, marketingOptIn: input?.marketingOptIn === true };
}

/**
 * Supabase workspaces create the customer and credential in one transaction.
 * A matching contact isn't proof of ownership. People can invite an existing
 * contact to set a password through a single-use link sent to that address.
 */
export async function signUp(input: SignUpInput): Promise<Session> {
  const { name, email, password, marketingOptIn } = validateSignUpInput(input);

  if (workspacesEnabled()) {
    requireWorkspace();
    // Validate that the API can issue a session before writing the account.
    getAuthSecret();
  }
  const user = await withProjectShopData(() => registerShopper({ name, email, password, marketingOptIn }));
  return issueSession(user);
}

async function registerShopper({ name, email, password, marketingOptIn }: ValidatedSignUp): Promise<AuthUser> {
  const identityStore = getIdentityStore();
  if (identityStore.registerCustomer) {
    const passwordHash = await hashPassword(password);
    const customerId = await identityStore.registerCustomer({ name, email, passwordHash, marketingOptIn });
    const identity = await identityStore.findByEmail(email);
    if (!identity?.sessionVersion || identity.customerId !== customerId || identity.passwordHash !== passwordHash || identity.disabledAt) {
      throw unauthorized();
    }
    return { id: `customer:${customerId}`, email, name, scope: "shop", customerId, sessionVersion: identity.sessionVersion };
  }

  const existingIdentity = await identityStore.findByEmail(email);
  if (existingIdentity) {
    throw new CmsError("conflict", "An account with this email already exists.");
  }

  const matchingCustomers = await findRecords("customers", (record) => normalizeEmail(record.values.email) === email);
  // Match the database registration guard even if commerce was switched off.
  // An auth-only site cannot expose orders but may still have legacy history.
  const orders = collectionRegistry.find(({ id }) => id === "orders")!;
  const { records } = await getDataStore().listRecords(orders, {});
  if (matchingCustomers.length || records.some(({ values }) => !values.shopOwnershipRequired && normalizeEmail(values.customerEmail) === email)) {
    throw new CmsError("conflict", "This email already has an account or customer activity.");
  }
  const passwordHash = await hashPassword(password);

  const { id: customerId } = await createSystemRecord("customers", { name, email, marketingOptIn });

  const identity = await identityStore.create({ email, passwordHash, customerId });
  return { id: `customer:${customerId}`, email, name, scope: "shop", customerId, sessionVersion: identity.sessionVersion };
}

function timingSafeStringEqual(expectedValue: string, actualValue: string): boolean {
  const expected = Buffer.from(expectedValue);
  const actual = Buffer.from(actualValue);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Agency store sign-in: the person must exist and still have access
 * somewhere. A password is always checked when the person has one; people
 * without one (imported without `CMS_EDITORS`) sign in with any password
 * only on a local file or memory store in open mode.
 */
async function signInAgency(email: string, password: string): Promise<Session> {
  const { doc } = await loadAgency({ fresh: true });
  const person = findPersonByEmail(doc, email);
  const member = person && canSignIn(doc, person.id) ? person : undefined;
  // Always one hash, so the time taken doesn't say whether the email has an account.
  const matches = await verifyPassword(password, member?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!member) throw unauthorized();
  if (member.passwordHash) {
    if (!matches) throw unauthorized();
  } else if (isHosted() || agencyStoreKind() === "supabase" || getCmsAuthMode() !== "open") {
    throw unauthorized();
  }
  await touchPerson(doc, member.id);
  return issueSession({ id: member.id, email: member.email, name: member.name, scope: "cms", sessionVersion: member.sessionVersion });
}

async function signInCms(email: string, password: string): Promise<Session> {
  if (agencyEnabled()) return signInAgency(email, password);
  if (workspacesEnabled() && editorWorkspaces(email).length === 0) throw unauthorized();
  const mode = workspacesEnabled() && isHosted() ? "env" : getCmsAuthMode();

  if (mode === "open") {
    const user: AuthUser = { id: `cms:${email}`, email, name: email, scope: "cms", role: "editor" };
    return issueSession(user);
  }

  const editors = getCmsEditors();
  const matched = editors.find((editor) => editor.email === email);
  const isMatch = matched !== undefined && timingSafeStringEqual(matched.password, password);
  if (!isMatch) {
    throw unauthorized();
  }

  const user: AuthUser = { id: `cms:${email}`, email, name: email, scope: "cms", role: "editor" };
  return issueSession(user);
}

async function signInShop(email: string, password: string): Promise<Session> {
  if (workspacesEnabled()) requireWorkspace();
  requireFeature("auth");
  const allowOpenPasswords = !sharedShopBinding() && shopOpenPasswords();
  const user = await withProjectShopData(() => verifyShopper(email, password, allowOpenPasswords));
  return issueSession(user);
}

async function verifyShopper(email: string, password: string, allowOpenPasswords: boolean): Promise<AuthUser> {
  const identityStore = getIdentityStore();
  let identity = await identityStore.findByEmail(email);

  if (identity?.disabledAt) {
    // Say why only to someone who knows the password; everyone else gets the usual answer.
    if (identity.passwordHash && (await verifyPassword(password, identity.passwordHash))) {
      throw new CmsError("forbidden", "This account is disabled. Contact the site to have it turned back on.");
    }
    if (!identity.passwordHash) await verifyPassword(password, DUMMY_PASSWORD_HASH);
    throw unauthorized();
  }

  if (!identity) {
    if (!allowOpenPasswords || identityStore.registerCustomer) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      throw unauthorized();
    }
    const matchingCustomers = await findRecords("customers", (record) => normalizeEmail(record.values.email) === email);
    const customer = matchingCustomers[0];
    if (!customer) {
      throw unauthorized();
    }

    // Dev convenience (SHOP_OPEN_PASSWORDS): a seeded/site-created customer
    // with no identity yet accepts any password on first sign-in, and that
    // password becomes its identity going forward.
    const passwordHash = await hashPassword(password);
    console.warn(`[auth] SHOP_OPEN_PASSWORDS: creating an identity for "${email}" on first sign-in.`);
    identity = await identityStore.create({ email, passwordHash, customerId: customer.id });
  } else if (identity.passwordHash) {
    const isValid = await verifyPassword(password, identity.passwordHash);
    if (!isValid) {
      throw unauthorized();
    }
  } else {
    // Even local demo shortcuts must not bypass a pending invitation.
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    throw unauthorized();
  }

  const customerRecord = await getRecord("customers", identity.customerId);
  const customer = toCustomer(customerRecord);

  // Best effort: a failed stamp shouldn't stop someone signing in.
  await identityStore.update(identity.id, { lastSignedInAt: new Date().toISOString() }).catch((error: unknown) => {
    console.warn(`[auth] couldn't record the sign-in for ${identity?.id}: ${(error as Error).message}`);
  });

  return { id: `customer:${identity.customerId}`, email, name: customer.name || email, scope: "shop", customerId: identity.customerId, ...(identity.sessionVersion ? { sessionVersion: identity.sessionVersion } : {}) };
}

/** `signIn({ email, password, scope })` -> `Session`. `scope` defaults to `"shop"`. */
export async function signIn(input: SignInRequest): Promise<Session> {
  const scope: AuthScope = input?.scope === "cms" ? "cms" : "shop";
  const email = normalizeEmail(input?.email);
  const password = typeof input?.password === "string" ? input.password : "";

  if (!email || !password || typedTextProblem(email)) {
    throw unauthorized();
  }

  return scope === "cms" ? signInCms(email, password) : signInShop(email, password);
}

export async function getAccount(user: AuthUser): Promise<{ customer: Customer }> {
  if (!user.customerId) {
    throw new CmsError("not_found", "No customer record for this session.");
  }
  const record = await getRecord("customers", user.customerId);
  return { customer: toCustomer(record) };
}

const ALLOWED_ACCOUNT_KEYS = ["name", "phone", "address", "city", "postalCode", "country", "marketingOptIn"] as const;

/** The same limits as checkout, which fills these in. */
const accountText = {
  name: ["name", 200], phone: ["phone number", 64], address: ["address", 500], city: ["city", 200],
  postalCode: ["postal code", 32], country: ["country", 200]
} as const;

/**
 * Applies `patch` to the signed-in shopper's `customers` record, ignoring
 * any key outside `ALLOWED_ACCOUNT_KEYS` even if the caller's JSON body
 * includes one (e.g. a crafted `totalOrders`/`email` — those stay
 * `readOnly` and untouched, same as `updateSystemRecord`'s own guarantee for
 * fields this function never forwards).
 */
export async function updateAccount(user: AuthUser, patch: UpdateAccountRequest): Promise<{ customer: Customer }> {
  if (!user.customerId) {
    throw new CmsError("not_found", "No customer record for this session.");
  }

  const values: Partial<Record<string, CmsRecordValue>> = {};
  const source = patch as Record<string, unknown> | null | undefined;

  for (const key of ALLOWED_ACCOUNT_KEYS) {
    if (!source || !Object.prototype.hasOwnProperty.call(source, key)) {
      continue;
    }
    const raw = source[key];
    if (key === "marketingOptIn" && typeof raw !== "boolean") {
      throw new CmsError("validation", "Choose whether to receive marketing emails.");
    }
    if (key !== "marketingOptIn" && typeof raw === "string") {
      const [label, maximum] = accountText[key];
      const problem = typedTextProblem(raw, maximum);
      if (problem) {
        throw new CmsError("validation", problem === "long"
          ? `Shorten the ${label} to ${maximum} characters or fewer.`
          : `The ${label} has characters that can't be used. Type it again.`);
      }
    }
    values[key] = key === "marketingOptIn" ? raw === true : typeof raw === "string" ? raw : "";
  }

  const record = await updateSystemRecord("customers", user.customerId, values);
  return { customer: toCustomer(record) };
}
