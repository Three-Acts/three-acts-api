import { ok, withMethods } from "../http/response.js";

export default withMethods(["GET"], (_request, response) => {
  ok(response, {
    service: "three-acts-api",
    status: "healthy",
    timestamp: new Date().toISOString()
  });
});
