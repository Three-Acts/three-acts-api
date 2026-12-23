import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerCatalog, serverInfo, serverOptions } from "../../tools/source-mcp/catalog.mjs";
import { invokeManagement } from "../http/dispatch.js";
import { requireAgencyPerson } from "../services/agency/service.js";
import { readBearer } from "../services/auth/sessions.js";
import { ApiError, withApi } from "../services/http.js";
import { agencyEnabled } from "../services/workspaces.js";

/** Stateless Streamable HTTP. Every call has a fresh server and an individually
 * verified Source bearer. Route handlers enforce their own site permissions. */
export default withApi(["POST"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  if (!agencyEnabled()) throw new ApiError(404, "feature_disabled", "Source MCP requires the agency directory.");
  const origin = request.headers.origin;
  if (origin && !process.env.API_ALLOWED_ORIGINS?.split(",").map(s => s.trim()).includes(origin)) {
    throw new ApiError(403, "forbidden", "Unknown MCP origin.");
  }
  const token = readBearer(request);
  if (!token) {
    response.setHeader("WWW-Authenticate", 'Bearer realm="Three Acts Source"');
    throw new ApiError(401, "unauthorized", "Supply a Source session.");
  }
  await requireAgencyPerson(request);
  if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
    throw new ApiError(400, "invalid_request", "Send one JSON-RPC request.");
  }
  const server = new McpServer(serverInfo, serverOptions);
  registerCatalog(server, { token, origin: "https://source.internal", transport: invokeManagement });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const headers = new Headers();
    for (const key of ["accept", "content-type", "mcp-protocol-version"]) {
      const value = request.headers[key];
      if (typeof value === "string") headers.set(key, value);
    }
    const result = await transport.handleRequest(new Request("https://source.internal/api/mcp", { method: "POST", headers }),
      { parsedBody: request.body });
    result.headers.forEach((value, key) => response.setHeader(key, value));
    response.status(result.status).end(await result.text());
  } finally {
    await server.close();
  }
});
