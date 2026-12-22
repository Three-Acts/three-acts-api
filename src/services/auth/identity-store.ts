import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CmsError, type SitePerson, type SitePersonSource } from "../../domains/cms-schema/index.js";
import { resolveDataDir } from "../cms/file-store.js";
import { resolveSiteDataDir } from "../cms/resolve-store.js";
import { getServiceClient } from "../supabase.js";
import { isHosted, requireWorkspace, workspacesEnabled } from "../workspaces.js";

/**
 * A shop credential, linking a login email to a password hash and the
 * `customers` record it authenticates as. Never a CMS collection — this is
 * deliberately outside the Data Store/`/api/cms/*` surface so password
 * hashes are never reachable through the CMS.
 */
export type Identity = {
  sessionVersion?: string;
  id: string;
  /** Always lowercase — see `findByEmail`/`create`. */
  email: string;
  /** `null` for an identity that hasn't set a password yet (not currently produced by any caller, but part of the shape). */
  passwordHash: string | null;
  /** The `customers` record this identity signs in as. */
  customerId: string;
  createdAt: string;
  /** Set when an editor disables the account: it can't sign in until enabled. Older stores omit it. */
  disabledAt?: string | null;
  accessHistory?: SitePerson["accessHistory"];
  /** Stamped on each successful sign-in. */
  lastSignedInAt?: string | null;
  /** How the account came to be; `signed_up` when a store predates it. */
  source?: SitePersonSource;
};

/** What editors can change on an account (never its password). */
export type IdentityPatch = Partial<Pick<Identity, "disabledAt" | "lastSignedInAt">>;

export type NewIdentity = {
  email: string;
  passwordHash: string | null;
  customerId: string;
  source?: SitePersonSource;
  /** When the account began, if earlier than now (an import keeps the old system's date). */
  createdAt?: string;
};

export interface IdentityStore {
  /** Creates a new customer and credential together when the store can transact both writes. */
  registerCustomer?(input: { name: string; email: string; passwordHash: string; marketingOptIn: boolean }): Promise<string>;
  findByEmail(email: string): Promise<Identity | null>;
  create(identity: NewIdentity): Promise<Identity>;
  replacePassword(expected: Identity, passwordHash: string): Promise<Identity | null>;
  /** Every account, newest first. */
  list(): Promise<Identity[]>;
  findById(id: string, includeAccessHistory?: boolean): Promise<Identity | null>;
  /** Throws `not_found` when the account is gone. */
  update(id: string, patch: IdentityPatch): Promise<Identity>;
  /** Removes the credential only; the customer record and its orders stay. */
  delete(id: string): Promise<void>;
}

function newIdentity(identity: NewIdentity, email: string): Identity {
  return {
    id: randomUUID(),
    sessionVersion: randomUUID(),
    email,
    passwordHash: identity.passwordHash,
    customerId: identity.customerId,
    createdAt: identity.createdAt ?? new Date().toISOString(),
    disabledAt: null,
    lastSignedInAt: null,
    source: identity.source ?? "signed_up"
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Match the database trigger. A sign-in or password reset is never an access change. */
function applyIdentityPatch(identity: Identity, patch: IdentityPatch): Identity {
  const next = { ...identity, ...patch, ...(patch.disabledAt ? { sessionVersion: randomUUID() } : {}) };
  if (Boolean(identity.disabledAt) !== Boolean(next.disabledAt)) {
    const prior = identity.accessHistory ?? (identity.disabledAt ? [{ disabled: true, changedAt: identity.disabledAt }] : []);
    next.accessHistory = [
      { disabled: Boolean(next.disabledAt), changedAt: next.disabledAt ?? new Date().toISOString() },
      ...prior.slice(0, 49)
    ];
  }
  return next;
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
}

type StoredFile = { identities: Identity[] };

/**
 * `IdentityStore` backed by `<CMS_DATA_DIR>/identities.json`, written
 * atomically (write `.tmp`, then rename) the same way `FileDataStore` writes
 * each collection file. Mutations are serialized through a single write
 * queue (there's only ever one file here, unlike the per-collection queues
 * in `FileDataStore`) so concurrent sign-ups/sign-ins never race on disk.
 */
export class FileIdentityStore implements IdentityStore {
  private readonly filePath: string;
  private state: Promise<Identity[]> | undefined;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options?: { dir?: string }) {
    const dir = options?.dir ?? resolveDataDir();
    this.filePath = path.join(dir, "identities.json");
  }

  private load(): Promise<Identity[]> {
    if (!this.state) {
      this.state = this.readFromDisk();
    }
    return this.state;
  }

  private async readFromDisk(): Promise<Identity[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredFile>;
      return Array.isArray(parsed.identities) ? parsed.identities : [];
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
      return [];
    }
  }

  private mutate<T>(action: (identities: Identity[]) => { next: Identity[]; result: T }): Promise<T> {
    const operation = this.writeQueue.then(async () => {
      const { next, result } = action(await this.load());
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      const payload: StoredFile = { identities: next };
      await writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
      await rename(tmpPath, this.filePath);
      this.state = Promise.resolve(next);
      return result;
    });
    this.writeQueue = operation.then(() => {}, () => {});
    return operation;
  }

  async findByEmail(email: string): Promise<Identity | null> {
    const identities = await this.load();
    const normalized = normalizeEmail(email);
    return identities.find((identity) => identity.email === normalized) ?? null;
  }

  create(identity: NewIdentity): Promise<Identity> {
    const normalized = normalizeEmail(identity.email);

    return this.mutate((identities) => {
      if (identities.some((existing) => existing.email === normalized)) {
        throw new CmsError("conflict", "An account with this email already exists.");
      }

      const created = newIdentity(identity, normalized);
      return { next: [created, ...identities], result: { ...created } };
    });
  }

  async list(): Promise<Identity[]> {
    return (await this.load()).map((identity) => ({ ...identity }));
  }

  async findById(id: string): Promise<Identity | null> {
    const found = (await this.load()).find((identity) => identity.id === id);
    return found ? { ...found } : null;
  }

  update(id: string, patch: IdentityPatch): Promise<Identity> {
    return this.mutate((identities) => {
      const index = identities.findIndex((identity) => identity.id === id);
      if (index < 0) throw new CmsError("not_found", "Account not found.");
      const next = [...identities];
      next[index] = applyIdentityPatch(next[index], patch);
      return { next, result: { ...next[index] } };
    });
  }

  delete(id: string): Promise<void> {
    return this.mutate((identities) => {
      if (!identities.some((identity) => identity.id === id)) throw new CmsError("not_found", "Account not found.");
      return { next: identities.filter((identity) => identity.id !== id), result: undefined };
    });
  }

  replacePassword(expected: Identity, passwordHash: string): Promise<Identity | null> {
    return this.mutate<Identity | null>((identities) => {
      const next = [...identities];
      return { next, result: replaceActive(next, expected, passwordHash) };
    });
  }
}

function replaceActive(rows: Identity[], expected: Identity, passwordHash: string): Identity | null {
  const index = rows.findIndex((row) => row.id === expected.id && !row.disabledAt &&
    row.sessionVersion === expected.sessionVersion && row.passwordHash === expected.passwordHash);
  if (index < 0) return null;
  rows[index] = { ...rows[index], passwordHash, sessionVersion: randomUUID() };
  return { ...rows[index] };
}

/** In-process `IdentityStore` for local dev without a file backend, and for tests. State lives for the lifetime of this process only. */
export class MemoryIdentityStore implements IdentityStore {
  private identities: Identity[] = [];

  async findByEmail(email: string): Promise<Identity | null> {
    const normalized = normalizeEmail(email);
    return this.identities.find((identity) => identity.email === normalized) ?? null;
  }

  async create(identity: NewIdentity): Promise<Identity> {
    const normalized = normalizeEmail(identity.email);
    if (this.identities.some((existing) => existing.email === normalized)) {
      throw new Error(`An identity for "${normalized}" already exists.`);
    }

    const created = newIdentity(identity, normalized);
    this.identities = [created, ...this.identities];
    return { ...created };
  }

  async list(): Promise<Identity[]> {
    return this.identities.map((identity) => ({ ...identity }));
  }

  async findById(id: string): Promise<Identity | null> {
    const found = this.identities.find((identity) => identity.id === id);
    return found ? { ...found } : null;
  }

  async update(id: string, patch: IdentityPatch): Promise<Identity> {
    const index = this.identities.findIndex((identity) => identity.id === id);
    if (index < 0) throw new CmsError("not_found", "Account not found.");
    this.identities[index] = applyIdentityPatch(this.identities[index], patch);
    return { ...this.identities[index] };
  }

  async delete(id: string): Promise<void> {
    if (!this.identities.some((identity) => identity.id === id)) throw new CmsError("not_found", "Account not found.");
    this.identities = this.identities.filter((identity) => identity.id !== id);
  }

  async replacePassword(expected: Identity, passwordHash: string): Promise<Identity | null> {
    return replaceActive(this.identities, expected, passwordHash);
  }
}

type IdentityRow = {
  id: string;
  email: string;
  password_hash: string | null;
  customer_id: string;
  created_at: string;
  session_version: string | null;
  disabled_at: string | null;
  access_history?: SitePerson["accessHistory"];
  last_signed_in_at: string | null;
  source: SitePersonSource;
};

const IDENTITY_COLUMNS = "id,email,password_hash,customer_id,created_at,session_version,disabled_at,last_signed_in_at,source";

function toIdentity(row: IdentityRow): Identity {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    customerId: row.customer_id,
    createdAt: row.created_at,
    sessionVersion: row.session_version ?? undefined,
    disabledAt: row.disabled_at,
    accessHistory: row.access_history,
    lastSignedInAt: row.last_signed_in_at,
    source: row.source
  };
}

/** Durable credentials in the same database as the site's customer records. */
export class SupabaseIdentityStore implements IdentityStore {
  constructor(private readonly client: SupabaseClient) {}

  async registerCustomer(input: { name: string; email: string; passwordHash: string; marketingOptIn: boolean }): Promise<string> {
    const { data, error } = await this.client.rpc("register_shop_customer", {
      customer_name: input.name,
      account_email: normalizeEmail(input.email),
      account_password_hash: input.passwordHash,
      customer_marketing_opt_in: input.marketingOptIn
    });
    if (error?.code === "23505") {
      throw new CmsError("conflict", "An existing account or customer profile uses this email. Sign in or contact the site for help.");
    }
    if (error) throw new Error(`Customer registration failed (${error.code}).`);
    if (typeof data !== "string") throw new Error("The registration function did not return a customer ID.");
    return data;
  }

  async findByEmail(email: string): Promise<Identity | null> {
    const { data, error } = await this.client.from("shop_identities")
      .select(IDENTITY_COLUMNS)
      .eq("email", normalizeEmail(email))
      .maybeSingle()
      .overrideTypes<IdentityRow, { merge: false }>();
    if (error) throw new Error(`Identity lookup failed (${error.code}).`);
    return data ? toIdentity(data) : null;
  }

  async create(identity: NewIdentity): Promise<Identity> {
    const { data, error } = await this.client.from("shop_identities")
      .insert({
        email: normalizeEmail(identity.email),
        password_hash: identity.passwordHash,
        customer_id: identity.customerId,
        source: identity.source ?? "signed_up",
        ...(identity.createdAt ? { created_at: identity.createdAt } : {})
      })
      .select(IDENTITY_COLUMNS)
      .single()
      .overrideTypes<IdentityRow, { merge: false }>();
    if (error?.code === "23505") throw new CmsError("conflict", "An account with this email already exists.");
    if (error) throw new Error(`Identity creation failed (${error.code}).`);
    return toIdentity(data);
  }

  async replacePassword(expected: Identity, passwordHash: string): Promise<Identity | null> {
    // The database rotates the version in the same UPDATE. Never send
    // password hashes in PostgREST URL filters.
    let query = this.client.from("shop_identities").update({ password_hash: passwordHash })
      .eq("id", expected.id).is("disabled_at", null);
    query = expected.sessionVersion ? query.eq("session_version", expected.sessionVersion) : query.is("session_version", null);
    const { data, error } = await query.select(IDENTITY_COLUMNS).maybeSingle().overrideTypes<IdentityRow, { merge: false }>();
    if (error) throw new Error(`Identity password update failed (${error.code}).`);
    return data ? toIdentity(data) : null;
  }

  async list(): Promise<Identity[]> {
    const result: Identity[] = [];
    for (;;) {
      const { data, error, count } = await this.client.from("shop_identities")
        .select(IDENTITY_COLUMNS, { count: "exact" })
        .order("created_at", { ascending: false }).order("id")
        .range(result.length, result.length + 499)
        .overrideTypes<IdentityRow[], { merge: false }>();
      if (error) throw new Error(`Identity list failed (${error.code}).`);
      if (!data?.length) return result;
      result.push(...data.map(toIdentity));
      if (count !== null && result.length >= count) return result;
    }
  }

  async findById(id: string, includeAccessHistory = false): Promise<Identity | null> {
    const { data, error } = await this.client.from("shop_identities")
      .select(includeAccessHistory ? IDENTITY_COLUMNS + ",access_history" : IDENTITY_COLUMNS)
      .eq("id", id)
      .maybeSingle()
      .overrideTypes<IdentityRow, { merge: false }>();
    // An id that isn't a uuid can't name an account.
    if (error?.code === "22P02") return null;
    if (error) throw new Error(`Identity lookup failed (${error.code}).`);
    return data ? toIdentity(data) : null;
  }

  async update(id: string, patch: IdentityPatch): Promise<Identity> {
    const row: Partial<IdentityRow> = {};
    if (patch.disabledAt !== undefined) row.disabled_at = patch.disabledAt;
    if (patch.lastSignedInAt !== undefined) row.last_signed_in_at = patch.lastSignedInAt;
    const { data, error } = await this.client.from("shop_identities")
      .update(row)
      .eq("id", id)
      .select(IDENTITY_COLUMNS)
      .maybeSingle()
      .overrideTypes<IdentityRow, { merge: false }>();
    if (error && error.code !== "22P02") throw new Error(`Identity update failed (${error.code}).`);
    if (!data) throw new CmsError("not_found", "Account not found.");
    return toIdentity(data);
  }

  async delete(id: string): Promise<void> {
    const { data, error } = await this.client.from("shop_identities").delete().eq("id", id).select("id").maybeSingle();
    if (error && error.code !== "22P02") throw new Error(`Identity delete failed (${error.code}).`);
    if (!data) throw new CmsError("not_found", "Account not found.");
  }
}

const fileStores = new Map<string, FileIdentityStore>();
let legacyStore: IdentityStore | undefined;
let testStore: IdentityStore | undefined;

/** Workspace mode always uses a durable store scoped to the selected site. */
export function getIdentityStore(): IdentityStore {
  if (testStore) return testStore;
  if (!workspacesEnabled()) {
    if (isHosted()) throw new CmsError("unavailable", "Configure a registered site.");
    legacyStore ??= new FileIdentityStore();
    return legacyStore;
  }

  requireWorkspace();
  const client = getServiceClient();
  if (client) return new SupabaseIdentityStore(client);
  if (isHosted()) throw new CmsError("unavailable", "Site database is not configured.");

  const dir = resolveSiteDataDir();
  let store = fileStores.get(dir);
  if (!store) {
    store = new FileIdentityStore({ dir });
    fileStores.set(dir, store);
  }
  return store;
}

/** Test seam: pins the store `getIdentityStore()` returns. Pass `undefined` to clear the override. */
export function setIdentityStoreForTests(store: IdentityStore | undefined): void {
  testStore = store;
  legacyStore = undefined;
  fileStores.clear();
}
