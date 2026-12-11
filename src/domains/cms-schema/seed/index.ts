import { studioSeed } from "./studio.js";
export { studioSeed } from "./studio.js";
/**
 * Merges the three domain seeds (content, shop, site) into one dataset for
 * the "Three Acts" demo brand — the template selling itself. See `./keys.ts`
 * for the shared brand and cross-reference contract each seed builds against.
 */
import { contentSeed } from "./content.js";
import { shopSeed } from "./shop.js";
import { siteSeed } from "./site.js";
import type { SeedCollections } from "./types.js";

export * from "./types.js";
export * from "./keys.js";
export { contentSeed } from "./content.js";
export { shopSeed } from "./shop.js";
export { siteSeed } from "./site.js";

/**
 * Every seed collection, merged (content + shop + site). Treat as read-only —
 * backends that mutate records must start from `cloneSeedCollections()`.
 */
export const seedCollections: SeedCollections = { ...contentSeed, ...shopSeed, ...siteSeed, ...studioSeed };

/** A fresh deep copy of every seed collection, safe to mutate (mock backends, memory stores, tests). */
export function cloneSeedCollections(): SeedCollections {
  return structuredClone(seedCollections);
}
