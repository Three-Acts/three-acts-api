import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerCatalog, serverInfo } from "./catalog.mjs";

const server = new McpServer(serverInfo);
registerCatalog(server, {
  token: process.env.SOURCE_SESSION_TOKEN,
  origin: process.env.SOURCE_API_ORIGIN || "https://api.threeacts.dev",
  transport: fetch
});
await server.connect(new StdioServerTransport());
