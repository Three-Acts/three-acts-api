import { readFile } from "node:fs/promises";
import { parseEditorialCollections } from "../src/services/cms/site-registry.js";
import { fullSchemaSql } from "./schema/sql.js";

const [configFile] = process.argv.slice(2);
if (!configFile) {
  console.error("Pass the path to a site editorial collection JSON file.");
  process.exitCode = 1;
} else {
  try {
    const definitions = parseEditorialCollections(await readFile(configFile, "utf8"));
    console.log(`begin;\nset local search_path = public, pg_catalog;\n\n${fullSchemaSql(definitions)}\ncommit;`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Failed to read the editorial collection configuration.");
    process.exitCode = 1;
  }
}
