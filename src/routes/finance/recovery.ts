import { requireFinanceOperator } from "../../services/finance/recovery-auth.js";
import { recoverPayments, recoveryQueue } from "../../services/finance/recovery.js";
import { ok, withApi } from "../../services/http.js";

export default withApi(["GET", "POST"], async (request, response) => {
  requireFinanceOperator(request);
  if (request.method === "GET") {
    ok(response, await recoveryQueue());
    return;
  }
  const result = await recoverPayments();
  const queue = await recoveryQueue();
  const overdue = queue.available && queue.attempts.some((attempt) => attempt.overdue);
  ok(response, { ...result, overdue });
}, "required");
