import { createServer } from "node:http";
import { URL, fileURLToPath } from "node:url";
import { loadEnvFile } from "node:process";
import { dispatch } from "../src/http/dispatch.js";

if (process.env.THREE_ACTS_SKIP_LOCAL_ENV !== "1") {
  try {
    loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const port = Number(process.env.PORT ?? 5175);
const host = process.env.HOST ?? "0.0.0.0";

const server = createServer(dispatch);
server.listen(port, host, () => {
  const bound = server.address();
  const listeningPort = typeof bound === "object" && bound !== null ? bound.port : port;
  console.log(`API dev server listening on http://localhost:${listeningPort}`);
});
