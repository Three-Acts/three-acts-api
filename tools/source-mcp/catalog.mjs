import { registerTools } from "./client.mjs";
import { directory } from "./directory.mjs";
import { content, richText } from "./content.mjs";
import { media } from "./media.mjs";
import { siteSetup } from "./site-setup.mjs";
import { publishing } from "./publishing.mjs";

export const serverInfo = { name: "three_acts_source", title: "Three Acts Source", version: "2.0.0" };
export const serverOptions = {
  instructions: "Source manages website content. Layout and design live in the website's code. " + richText +
    " Long values in list_items and review_queue are previews: read get_item before changing one."
};

export function registerCatalog(server, options) {
  const tools = registerTools(server, options);
  directory(tools);
  content(tools);
  media(tools);
  publishing(tools);
  siteSetup(tools);
}
