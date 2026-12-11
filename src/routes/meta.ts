import { ok, withMethods } from "../http/response.js";

export default withMethods(["GET"], (_request, response) => {
  ok(response, {
    service: "three-acts-api",
    description: "Server-side bridge for CMS, web, integrations, and automations.",
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "development"
  });
});
