/**
 * Prints the shared CMS registry (`@three-acts/cms-schema`) as plain JSON, so
 * non-TypeScript tools (or a quick `jq`/diff) can consume the collection
 * config without importing the package.
 *
 * Usage: `npm run schema:json`
 */
import { collectionRegistry } from "../src/domains/cms-schema/index.js";

console.log(JSON.stringify(collectionRegistry, null, 2));
