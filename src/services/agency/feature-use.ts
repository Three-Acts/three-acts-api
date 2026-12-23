import type { FeatureUse, SiteFeature } from "../../contracts/site-contract.js";
import type { Person } from "../../domains/agency/index.js";
import { getDataStore } from "../cms/resolve-store.js";
import { siteCollectionRegistry } from "../cms/site-registry.js";
import { editableFormDefinitions } from "../forms/definitions.js";
import { ApiError } from "../http.js";
import { canManageShopAtSite } from "../shop/project-binding.js";
import { inSite, storedForms } from "./site-forms.js";

type Actor = Pick<Person, "id" | "sessionVersion">;
type Target = { key: string; siteSlug: string };
type Counted = keyof FeatureUse;

async function countRecords(collectionId: string): Promise<number> {
  const collection = siteCollectionRegistry().find(({ id }) => id === collectionId);
  // A linked site uses the products and customers of the project's shop. They aren't its own.
  return collection && canManageShopAtSite() ? getDataStore().countRecords(collection) : 0;
}

const counts: Record<Counted, () => Promise<number>> = {
  forms: async () => new Set([...editableFormDefinitions(), ...await storedForms()].map(({ id }) => id)).size,
  commerce: () => countRecords("products"),
  auth: () => countRecords("customers"),
  analytics: async () => {
    const settings = siteCollectionRegistry().find(({ id }) => id === "site-settings")!;
    const { records } = await getDataStore().listRecords(settings, {});
    return records.some(({ values, liveValues }) => values.analyticsProvider || liveValues?.analyticsProvider) ? 1 : 0;
  }
};

const isCounted = (feature: SiteFeature): feature is Counted => Object.hasOwn(counts, feature);

function countUse(person: Actor, target: Target, features: readonly SiteFeature[]) {
  return Promise.all(features.filter(isCounted).map(async (feature) => {
    const count = await inSite(person, target, counts[feature]).catch((error: unknown) => {
      // Name the reason only. A provider's message can hold stored values.
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unavailable";
      console.warn(`[agency] ${target.key}/${target.siteSlug} ${feature} use couldn't be counted (${code})`);
      return null;
    });
    return { feature, count };
  }));
}

/** What the switched-on features hold. A count that fails is left out, so the settings still open. Saving checks again. */
export async function readFeatureUse(person: Actor, target: Target, features: readonly SiteFeature[]): Promise<FeatureUse> {
  const used = await countUse(person, target, features);
  return Object.fromEntries(used.flatMap(({ feature, count }) => count ? [[feature, count]] : []));
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const described: Record<Counted, (count: number) => string> = {
  forms: (count) => plural(count, "form"),
  commerce: (count) => plural(count, "product"),
  auth: (count) => plural(count, "customer"),
  analytics: () => "an analytics provider"
};

/** Refuses to switch off a feature that still holds something, or one that can't be checked. */
export async function requireUnusedFeatures(person: Actor, target: Target, features: readonly SiteFeature[]): Promise<void> {
  const used = await countUse(person, target, features);
  if (used.some(({ count }) => count === null)) {
    throw new ApiError(503, "capability_use_unavailable", "What this site uses couldn’t be checked, so nothing was changed. Try again.");
  }
  const held = used.flatMap(({ feature, count }) => count ? [{ feature, count }] : []);
  if (!held.length) return;
  const list = new Intl.ListFormat("en-GB").format(held.map(({ feature, count }) => described[feature](count)));
  throw new ApiError(409, "capability_in_use", `This site still has ${list}. Remove ${held.length === 1 && held[0].count === 1 ? "it" : "them"} before you switch this off.`, {
    inUse: Object.fromEntries(held.map(({ feature, count }) => [feature, count]))
  });
}
