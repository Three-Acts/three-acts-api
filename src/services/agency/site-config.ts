import {
  conflict, forbidden, invalid, isAgencyAdmin, notFound, requireEmail, workspaceCapabilities, workspaceRole,
  type AgencyDocument, type Command, type Site, type SiteConfig, type SiteEmail, type SitePayments
} from "../../domains/agency/index.js";
import type { ShopPricing } from "../../domains/ecommerce/index.js";
import { ApiError } from "../http.js";
import { requireTestPaymentColumns } from "../finance/admission.js";
import { openPaymentsError, requirePaymentsPaused } from "../finance/lifecycle.js";
import { hostedProviders } from "../finance/registry.js";
import { siteDatabaseConfigured, unsettledPayments, type Unsettled } from "../finance/unsettled.js";
import { sealSecret, secretsEnabled } from "../site-secrets.js";
import { parseShopPricing, readShopPricing } from "../shop/pricing-settings.js";
import { storedCredential } from "../site-settings.js";
import { isHosted, siteEnv, withWorkspace } from "../workspaces.js";
import { mutateAgency, queryAgency } from "./service.js";

type Target = { key: string; siteSlug: string };
type Source = "stored" | "environment" | "none";
type Body = Record<string, unknown>;

export type SiteConfigView = {
  version: number;
  shop: ShopPricing | null;
  source: {
    shop: Source;
    payments?: Source;
    email?: Source;
    /** Where each supported credential comes from, by name. */
    credentials?: Record<string, Source>;
  };
  /** The rest is for agency admins only. */
  payments?: SitePayments | null;
  email?: SiteEmail | null;
  secrets?: Record<string, { set: true; updatedAt: string }>;
  providers?: typeof hostedProviders.catalog;
  encryption?: boolean;
  /** Open payments to check by hand after an emergency credential replacement. */
  affectedPayments?: Unsettled;
};

/** What an edit needs from the site's open payments before it can be saved. */
type Risk = { settled: boolean; providers: string[] };

const AGENCY_FIELDS = ["payments", "email", "secrets", "confirmCompromised"];
const FIELDS = ["expectedVersion", "shop", ...AGENCY_FIELDS];
const secretNames = () => ["RESEND_API_KEY", ...hostedProviders.credentialKeys];

function configurable(doc: AgencyDocument, actorId: string, { key, siteSlug }: Target): { site: Site; agencyAdmin: boolean } {
  const workspace = doc.workspaces.find((candidate) => candidate.key === key);
  if (!workspace || !workspaceRole(doc, actorId, workspace)) throw notFound("This workspace no longer exists.");
  if (!workspaceCapabilities(doc, actorId, workspace).manageSites) throw forbidden();
  const site = workspace.sites.find(({ slug }) => slug === siteSlug);
  if (!site) throw notFound("This site no longer exists.");
  return { site, agencyAdmin: isAgencyAdmin(doc, actorId) };
}

const sourceOf = (stored: unknown, environment: unknown): Source => stored ? "stored" : environment ? "environment" : "none";

function environmentPayments(read: (name: string) => string | undefined): SitePayments | null {
  const provider = hostedProviders.get(read("PAYMENT_PROVIDER") ?? "");
  if (!provider) return null;
  const mode = read("PAYMENT_MODE") ?? (isHosted() ? "live" : "demo");
  return {
    provider: provider.id,
    mode: mode === "live" ? "live" : "test",
    methods: read("PAYMENT_METHODS")?.split(",").map((method) => method.trim()) ?? provider.catalog?.methods.map(({ id }) => id) ?? [],
    ...(read("PAYMENT_REFUNDS") === "true" ? { refunds: true } : {})
  };
}

/** The site's own email key, or the agency's. Payment credentials are never the agency's. */
function environmentCredential(read: (name: string) => string | undefined, name: string): string | undefined {
  return name === "RESEND_API_KEY" ? process.env.EMAIL_PROVIDER?.trim() && process.env[name]?.trim() : read(name);
}

/** Environment values are shown for sections that aren't stored. Secret values are never read here. */
function view(key: string, site: Site, agencyAdmin: boolean): SiteConfigView {
  const config = site.config;
  const read = (name: string) => siteEnv(key, { slug: site.slug }, name);
  const pricing = read("SHOP_PRICING");
  const shop = config?.shop ?? (pricing === undefined ? null : readShopPricing(pricing) ?? null);
  const version = config?.version ?? 0;
  const shopSource = sourceOf(config?.shop, pricing);
  if (!agencyAdmin) return { version, shop, source: { shop: shopSource } };

  const from = process.env.EMAIL_PROVIDER?.trim() && process.env.EMAIL_FROM?.trim();
  return {
    version, shop,
    payments: config?.payments ?? environmentPayments(read),
    email: config?.email ?? (from ? { from } : null),
    secrets: Object.fromEntries(Object.entries(config?.secrets ?? {}).map(([name, { updatedAt }]) => [name, { set: true as const, updatedAt }])),
    source: {
      shop: shopSource,
      payments: sourceOf(config?.payments, read("PAYMENT_PROVIDER")),
      email: sourceOf(config?.email, from),
      credentials: Object.fromEntries(secretNames().map((name) => {
        const stored = storedCredential(config, name);
        return [name, sourceOf(stored === "stored", !stored && environmentCredential(read, name))];
      }))
    },
    providers: hostedProviders.catalog,
    encryption: secretsEnabled()
  };
}

export const readSiteConfig: Command<Target, SiteConfigView> = (doc, context, target) => {
  const { site, agencyAdmin } = configurable(doc, context.actorId, target);
  return view(target.key, site, agencyAdmin);
};

// ---------------------------------------------------------------------------
// Input

function object(field: string, value: unknown, keys: readonly string[]): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(field, "Send an object, or null to clear these settings.");
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw invalid(field, "These settings include a name that isn’t supported.");
  return value as Body;
}

function optionalBoolean(field: string, value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw invalid(field, "Choose on or off.");
  return value;
}

function readPayments(input: unknown, previous: SitePayments | undefined, now: string): SitePayments {
  const body = object("payments", input, ["provider", "mode", "methods", "refunds", "paused", "pausedAt"]);
  const provider = typeof body.provider === "string" ? hostedProviders.get(body.provider) : undefined;
  if (!provider?.catalog) throw invalid("payments.provider", "Choose a payment provider from the list.");
  const { mode, methods } = body;
  if (mode !== "test" && mode !== "live") throw invalid("payments.mode", "Choose test or live.");
  if (mode === "live" && provider.status === "sandbox-only") {
    throw invalid("payments.mode", `${provider.catalog.label} is available in test mode only until its sandbox checks are complete.`);
  }
  const offered = provider.catalog.methods.map(({ id }): string => id);
  if (!Array.isArray(methods) || !methods.length || new Set(methods).size !== methods.length || !methods.every((method) => offered.includes(method))) {
    throw invalid("payments.methods", "Choose at least one payment method that this provider offers.");
  }
  const refunds = optionalBoolean("payments.refunds", body.refunds);
  // A client that doesn't know about pausing must not resume payments by leaving it out.
  const paused = optionalBoolean("payments.paused", body.paused) ?? previous?.paused ?? false;
  return {
    provider: provider.id, mode, methods: methods as string[],
    ...(refunds ? { refunds } : {}),
    ...(paused ? { paused, pausedAt: previous?.paused && previous.pausedAt ? previous.pausedAt : now } : {})
  };
}

function readSender(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const named = /^([^<>"\p{Cc}]{1,80}?)\s*<([^<>\s]+)>$/u.exec(text);
  return named ? `${named[1].trim()} <${requireEmail("email.from", named[2])}>` : requireEmail("email.from", text);
}

function readEmail(input: unknown): SiteEmail {
  const { from, replyTo } = object("email", input, ["from", "replyTo"]);
  return { from: readSender(from), ...(replyTo ? { replyTo: requireEmail("email.replyTo", replyTo) } : {}) };
}

function readSecret(name: string, value: unknown): string | null {
  if (!secretNames().includes(name)) throw invalid("secrets", "This credential isn’t used by any supported provider.");
  if (value === null) return null;
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 4096 || /[\p{Cc}\s]/u.test(text)) throw invalid(`secrets.${name}`, "Paste the credential as a single value without spaces.");
  return text;
}

// ---------------------------------------------------------------------------
// Edits

type Configured = Pick<Site, "slug" | "config">;

/** For comparing only. A saved value that can't be opened is identified by its ciphertext. */
function effective(key: string, site: Configured, name: string): string | undefined {
  try {
    return siteEnv(key, site, name);
  } catch {
    return `unreadable:${site.config?.secrets?.[name]?.cipher}`;
  }
}

/** `replaced` holds the credentials an emergency replacement supplies. Nothing else may change in one. */
function paymentRisk(key: string, before: Configured, after: Configured, replaced?: ReadonlySet<string>): Risk {
  const changed = (name: string) => {
    const value = effective(key, before, name);
    return value !== undefined && value !== effective(key, after, name);
  };
  const active = effective(key, before, "PAYMENT_PROVIDER");
  const mode = (site: Configured) => effective(key, site, "PAYMENT_MODE") ?? (isHosted() ? "live" : "demo");
  const providers: string[] = [];
  let settled = false;
  for (const id of hostedProviders.ids) {
    const credentials = hostedProviders.get(id)!.credentialKeys.filter(changed);
    const switched = id === active && (changed("PAYMENT_PROVIDER") || mode(before) !== mode(after));
    if (!switched && !credentials.length) continue;
    if (replaced && !switched && credentials.every((name) => replaced.has(name))) continue;
    if (replaced) throw invalid("confirmCompromised", "An emergency replacement can only change credentials. Keep the provider and mode, and supply a new value for each one.");
    if (id === active) settled = true;
    else providers.push(id);
  }
  return { settled, providers };
}

/** One account's credentials are stored together or not at all, and removing them must not switch to another account. */
function checkStoredTogether(key: string, before: Configured, after: Configured) {
  for (const id of hostedProviders.ids) {
    const { credentialKeys, catalog } = hostedProviders.get(id)!;
    const label = catalog?.label ?? id;
    const storedIn = ({ config }: Configured) => credentialKeys.filter((name) => storedCredential(config, name) === "stored");
    const count = storedIn(after).length;
    if (count && count < credentialKeys.length) {
      throw invalid("secrets", `Save every ${label} credential together. Any credential left out would be missing at checkout.`);
    }
    if (!count && storedIn(before).length && credentialKeys.some((name) => siteEnv(key, { slug: after.slug }, name))) {
      throw conflict("credentials_in_environment",
        `Remove this site’s ${label} credentials from the API environment first. Otherwise payments would switch to that account.`);
    }
  }
  if (after.config?.email && before.config?.secrets?.RESEND_API_KEY && !after.config.secrets?.RESEND_API_KEY) {
    throw conflict("email_sender_active",
      "Clear this site’s email sender before removing its key, or save a new key. Otherwise its email would go out through the agency’s account.");
  }
}

/** With every credential present, refuse a combination that checkout would refuse later. */
function checkCredentials(key: string, site: Configured) {
  const payments = site.config?.payments;
  const provider = payments && hostedProviders.get(payments.provider);
  if (!provider) return;
  const readable = (name: string) => {
    const value = effective(key, site, name);
    return value !== undefined && !value.startsWith("unreadable:");
  };
  if (!provider.credentialKeys.every(readable)) return;
  let mode: string;
  try {
    mode = provider.create((name) => siteEnv(key, site, name)).mode;
  } catch {
    throw invalid("secrets", `These don’t look like ${provider.catalog?.label ?? provider.id} credentials. Check each one.`);
  }
  if ((mode === "live") !== (payments.mode === "live")) {
    throw invalid("secrets", mode === "live"
      ? "These are live credentials. Use the provider’s test credentials in test mode."
      : "These are test credentials. Use the provider’s live credentials in live mode.");
  }
}

type Edit = Target & { body: Body; unsettled?: Unsettled };

/** Without `unsettled`, a risky edit returns its risk and must not be stored. */
const editSiteConfig: Command<Edit, { risk?: Risk; testPayments: boolean; view: SiteConfigView }> = (doc, context, { key, siteSlug, body, unsettled }) => {
  const { site, agencyAdmin } = configurable(doc, context.actorId, { key, siteSlug });
  if (!agencyAdmin && AGENCY_FIELDS.some((field) => field in body)) {
    throw forbidden("Only the agency’s admins can change payments, email and credentials.");
  }
  if (Object.keys(body).some((field) => !FIELDS.includes(field))) throw invalid("config", "These settings include a name that isn’t supported.");
  const previous = site.config;
  if (body.expectedVersion !== (previous?.version ?? 0)) {
    throw conflict("config_changed", "These settings changed since you opened them. Reload before saving.");
  }
  if (body.confirmCompromised !== undefined && body.confirmCompromised !== true) throw invalid("confirmCompromised", "Confirm the emergency replacement.");

  const next: SiteConfig = { ...previous, version: (previous?.version ?? 0) + 1 };
  if (body.shop === null) delete next.shop;
  else if (body.shop !== undefined) {
    next.shop = parseShopPricing(body.shop);
    if (!next.shop) throw invalid("shop", "Complete the currency, VAT and delivery settings. Amounts use up to two decimal places.");
  }
  if (body.payments === null) delete next.payments;
  else if (body.payments !== undefined) next.payments = readPayments(body.payments, previous?.payments, context.now);
  if (body.email === null) delete next.email;
  else if (body.email !== undefined) next.email = readEmail(body.email);
  if (body.secrets !== undefined) {
    const secrets = { ...previous?.secrets };
    for (const [name, input] of Object.entries(object("secrets", body.secrets, secretNames()))) {
      const value = readSecret(name, input);
      if (value === null) delete secrets[name];
      else secrets[name] = { cipher: sealSecret(`${key}/${site.slug}`, name, value), updatedAt: context.now };
    }
    next.secrets = secrets;
  }

  const after = { slug: site.slug, config: next };
  const supplied = Object.entries(body.secrets ?? {}).filter(([, value]) => value !== null).map(([name]) => name);
  const risk = paymentRisk(key, site, after, body.confirmCompromised === true ? new Set(supplied) : undefined);
  if (body.secrets !== undefined) checkStoredTogether(key, site, after);
  if (body.payments !== undefined || body.secrets !== undefined) checkCredentials(key, after);
  const testPayments = Boolean(body.payments) && next.payments?.mode === "test";
  if (risk.settled) requirePaymentsPaused(previous, Date.parse(context.now));
  if (risk.settled || risk.providers.length) {
    if (!unsettled) return { risk, testPayments, view: view(key, site, agencyAdmin) };
    const blocking = risk.settled || unsettled.total > unsettled.attempts.length
      ? unsettled.total : unsettled.attempts.filter(({ provider }) => risk.providers.includes(provider)).length;
    if (blocking) throw openPaymentsError(blocking);
  }
  site.config = next;
  return { testPayments, view: view(key, site, agencyAdmin) };
};

/** Checks the edit, then the site's open payments when it could strand one, then stores it. */
export async function updateSiteConfig(doc: AgencyDocument, actorId: string, target: Target, body: Body): Promise<SiteConfigView> {
  const { key, siteSlug } = target;
  const { risk, testPayments } = queryAgency(doc, editSiteConfig, actorId, { ...target, body });
  if (testPayments && siteDatabaseConfigured(key, siteSlug)) {
    await withWorkspace({ headers: { "x-workspace": key, "x-site": siteSlug } }, true, requireTestPaymentColumns, true);
  }
  const emergency = body.confirmCompromised === true;
  // Read before an emergency replacement too: without the list, nobody would know what to check.
  const unsettled = risk || emergency ? await unsettledPayments(key, siteSlug) : undefined;
  const { result } = await mutateAgency(editSiteConfig, actorId, { ...target, body, unsettled });
  if (result.risk) throw new ApiError(409, "conflict", "Someone else changed this at the same time. Try again.");
  if (!emergency) return result.view;
  // A checkout may have started with the old credential until the change was stored.
  const affectedPayments = await unsettledPayments(key, siteSlug).catch(() => unsettled!);
  return { ...result.view, affectedPayments };
}
