import { isRecord } from "../../utils.js";
import type { RespondFn } from "./types.js";

/**
 * Success replies carry the write's billing-route warnings, which the config commit already
 * logged. Error replies, including a write that persisted but was not applied, stay unchanged.
 */
export function replyWithBillingRouteWarnings(
  respond: RespondFn | undefined,
  warnings: readonly string[],
  activationWarning?: string,
): RespondFn {
  return (...args) => {
    const [ok, payload] = args;
    if (ok && warnings.length > 0 && isRecord(payload)) {
      args[1] = { ...payload, billingRouteWarnings: warnings };
    }
    if (ok && activationWarning && isRecord(args[1])) {
      args[1] = { ...args[1], warnings: [activationWarning] };
    }
    // Forward the caller's exact arguments; responders and tests observe their arity.
    respond?.(...args);
  };
}
