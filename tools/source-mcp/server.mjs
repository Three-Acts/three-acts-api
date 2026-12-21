import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const token = process.env.SOURCE_SESSION_TOKEN;
if (!token) throw new Error("Provide a Source CMS session in SOURCE_SESSION_TOKEN.");
const origin = new URL(process.env.SOURCE_API_ORIGIN || "https://api.threeacts.dev");
if (origin.protocol !== "https:" && !(origin.protocol === "http:" && origin.hostname === "127.0.0.1")) {
  throw new Error("Use HTTPS or a local development API.");
}
const server = new McpServer({ name: "three-acts-source", version: "1.0.0" });
const slug = z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const site = { workspace: slug, site: slug };
const path = ({ workspace, site }) => `/api/cms/agency/workspaces/${workspace}/sites/${site}/schema`;

async function request(path, method, body) {
  const res = await fetch(new URL(path, origin.origin), {
    method, redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body && JSON.stringify(body)
  });
  const result = await res.json();
  const value = res.ok && result.ok ? result.data : { status: res.status, code: result.error?.code, message: result.error?.message };
  return { isError: !res.ok || !result.ok, content: [{ type: "text", text: JSON.stringify(value) }] };
}

server.registerTool("create_site", {
  description: "Create a website with no editorial collections. Use update_site_schema to add collections.",
  inputSchema: { ...site, name: z.string().min(1).max(80), projectKey: slug.optional() }
}, ({ workspace, site, name, projectKey }) =>
  request(`/api/cms/agency/workspaces/${workspace}/sites`, "POST", { slug: site, name, projectKey }));

server.registerTool("read_site_schema", {
  description: "Read the version and declared editorial collections for a site you administer.",
  inputSchema: site, annotations: { readOnlyHint: true }
}, args => request(path(args), "GET"));

server.registerTool("update_site_schema", {
  description: "Send the complete collection list after read_site_schema. New sites start empty. Select built-ins by id only and include their dependencies (articles needs authors and article-categories, case-studies and composer-examples need clients and services). Use custom- IDs for custom collections. Title and slug are automatic. Add optional fields or change labels. Existing fields cannot be removed or retyped.",
  inputSchema: {
    ...site, expectedVersion: z.number().int().nonnegative(),
    collections: z.array(z.union([
      z.strictObject({ id: z.enum(["articles", "authors", "article-categories", "faqs", "testimonials", "clients", "services", "case-studies", "composer-examples"]) }),
      z.strictObject({
        id: z.string(), label: z.string(), fields: z.array(z.strictObject({
          key: z.string(), label: z.string(), type: z.enum(["text","textarea","datetime","number","boolean","reference"]),
          required: z.boolean().optional(), format: z.literal("rich-text").optional(),
          collectionId: z.string().optional(), cardinality: z.enum(["single","multiple"]).optional()
        })).max(24)
      })
    ])).max(25)
  }
}, args => request(path(args), "PATCH", { expectedVersion: args.expectedVersion, collections: args.collections }));

server.registerTool("restrict_editor", {
  description: "Replace a workspace editor's allowed projects and websites. Two empty lists revoke access to all sites.",
  inputSchema: { workspace: slug, personId: z.string().regex(/^[a-zA-Z0-9_-]+$/), projects: z.array(slug), sites: z.array(slug) }
}, ({ workspace, personId, projects, sites }) =>
  request(`/api/cms/agency/workspaces/${workspace}/members/${personId}/access`, "PATCH", { access: { projects, sites } }));

await server.connect(new StdioServerTransport());
