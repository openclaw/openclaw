import { readSessionWorkStartChangedReason } from "../../config/sessions/work-start-error.js";
import type { SessionWorkStartChangedReason } from "../../config/sessions/work-start-error.js";

export class DispatchSessionRefreshRequiredError extends Error {
  readonly reason?: SessionWorkStartChangedReason;

  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "DispatchSessionRefreshRequiredError";
    this.reason = readSessionWorkStartChangedReason(cause);
  }
}
