import { requireFinanceAdministrator, requireFinanceOperator } from "../../services/finance/recovery-auth.js";
import { recoverSite, recoveryQueue } from "../../services/finance/recovery.js";
import { ok, withApi } from "../../services/http.js";

export default withApi(["GET", "POST"], async (request, response) => {
  // The list names customers. The service credential only starts a check.
  if (request.method === "GET") {
    requireFinanceAdministrator(request);
    return ok(response, await recoveryQueue());
  }
  requireFinanceOperator(request);
  ok(response, await recoverSite());
}, "required");
