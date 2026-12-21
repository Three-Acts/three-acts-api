import { registerTools } from "./client.mjs";
import { directory } from "./directory.mjs";
import { content } from "./content.mjs";
import { media } from "./media.mjs";
import { publishing } from "./publishing.mjs";

export const serverInfo = { name: "three_acts_source", title: "Three Acts Source", version: "2.0.0" };

export function registerCatalog(server, options) {
  const tools = registerTools(server, options);
  directory(tools);
  content(tools);
  media(tools);
  publishing(tools);
}
