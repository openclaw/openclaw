import { isRecord } from "../../utils.js";
import type { RespondFn } from "./types.js";

export function replyWithBillingRouteWarnings(
  respond: RespondFn | undefined,
  warnings: readonly string[],
): RespondFn {
  return (...args) => {
    const [ok, payload] = args;
    if (ok && warnings.length > 0 && isRecord(payload)) {
      args[1] = { ...payload, billingRouteWarnings: warnings };
    }
    respond?.(...args);
  };
}
