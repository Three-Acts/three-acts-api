import {
  conflict, forbidden, invalid, isAgencyAdmin, notFound, requireEmail, workspaceCapabilities, workspaceRole,
  type AgencyDocument, type Command, type Site, type SiteConfig, type SiteEmail
} from "../../domains/agency/index.js";
import type { ShopPricing } from "../../domains/ecommerce/index.js";
import { parseShopPricing, readShopPricing } from "../shop/pricing-settings.js";
import { siteEnv } from "../workspaces.js";

type Target = { key: string; siteSlug: string };
type Source = "stored" | "environment" | "none";

export type SiteConfigView = {
  version: number;
  shop: ShopPricing | null;
  /** Agency admins only, like its source. */
  email?: SiteEmail | null;
  source: { shop: Source; email?: Source };
};

const FIELDS = ["expectedVersion", "shop", "email"];

function configurable(doc: AgencyDocument, actorId: string, { key, siteSlug }: Target): { site: Site; agencyAdmin: boolean } {
  const workspace = doc.workspaces.find((candidate) => candidate.key === key);
  if (!workspace || !workspaceRole(doc, actorId, workspace)) throw notFound("This workspace no longer exists.");
  if (!workspaceCapabilities(doc, actorId, workspace).manageSites) throw forbidden();
  const site = workspace.sites.find(({ slug }) => slug === siteSlug);
  if (!site) throw notFound("This site no longer exists.");
  return { site, agencyAdmin: isAgencyAdmin(doc, actorId) };
}

const sourceOf = (stored: unknown, environment: unknown): Source => stored ? "stored" : environment ? "environment" : "none";

/** Environment values are shown for sections that aren't stored. */
function view(key: string, { slug, config }: Site, agencyAdmin: boolean): SiteConfigView {
  const pricing = siteEnv(key, { slug }, "SHOP_PRICING");
  const shop = config?.shop ?? (pricing === undefined ? null : readShopPricing(pricing) ?? null);
  const version = config?.version ?? 0;
  const source = { shop: sourceOf(config?.shop, pricing) };
  if (!agencyAdmin) return { version, shop, source };
  const from = process.env.EMAIL_PROVIDER?.trim() && process.env.EMAIL_FROM?.trim();
  return { version, shop, email: config?.email ?? (from ? { from } : null), source: { ...source, email: sourceOf(config?.email, from) } };
}

export const readSiteConfig: Command<Target, SiteConfigView> = (doc, context, target) => {
  const { site, agencyAdmin } = configurable(doc, context.actorId, target);
  return view(target.key, site, agencyAdmin);
};

function readSender(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const named = /^([^<>"\p{Cc}]{1,80}?)\s*<([^<>\s]+)>$/u.exec(text);
  return named ? `${named[1].trim()} <${requireEmail("email.from", named[2])}>` : requireEmail("email.from", text);
}

function readEmail(value: unknown): SiteEmail {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("email", "Send an object, or null to clear these settings.");
  if (Object.keys(value).some((name) => name !== "from" && name !== "replyTo")) {
    throw invalid("email", "These settings include a name that isn’t supported.");
  }
  const { from, replyTo } = value as Record<string, unknown>;
  return { from: readSender(from), ...(replyTo ? { replyTo: requireEmail("email.replyTo", replyTo) } : {}) };
}

/** Saves the sections in `body`. A section left out keeps its value, and `null` clears it. */
export const updateSiteConfig: Command<Target & { body: Record<string, unknown> }, SiteConfigView> = (doc, context, { body, ...target }) => {
  const { site, agencyAdmin } = configurable(doc, context.actorId, target);
  if (!agencyAdmin && "email" in body) throw forbidden("Only the agency’s admins can change email settings.");
  if (Object.keys(body).some((field) => !FIELDS.includes(field))) throw invalid("config", "These settings include a name that isn’t supported.");
  const version = site.config?.version ?? 0;
  if (body.expectedVersion !== version) {
    throw conflict("config_changed", "These settings changed since you opened them. Reload before saving.");
  }

  const next: SiteConfig = { ...site.config, version: version + 1 };
  if (body.shop === null) delete next.shop;
  else if (body.shop !== undefined) {
    next.shop = parseShopPricing(body.shop);
    if (!next.shop) throw invalid("shop", "Complete the currency, VAT and delivery settings. Amounts use up to two decimal places.");
  }
  if (body.email === null) delete next.email;
  else if (body.email !== undefined) next.email = readEmail(body.email);
  site.config = next;
  return view(target.key, site, agencyAdmin);
};
