import { readSessionWorkStartChangedReason } from "../../config/sessions/work-start-error.js";

export class DispatchSessionRefreshRequiredError extends Error {
  constructor(cause: Error) {
    const reason = readSessionWorkStartChangedReason(cause);
    super(reason ? `${cause.message} (reason=${reason})` : cause.message, { cause });
    this.name = "DispatchSessionRefreshRequiredError";
  }
}
