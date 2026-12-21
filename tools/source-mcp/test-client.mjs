import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function connect(api, token) {
  const client = new Client({ name: "integration", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("server.mjs", import.meta.url))],
    env: { SOURCE_SESSION_TOKEN: token, SOURCE_API_ORIGIN: "http://127.0.0.1:" + api.address().port }
  }));
  return client;
}
