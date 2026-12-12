import type { AgentMessage } from "../../runtime/index.js";

const REQUEST_BOUNDARY_COMPACTED_MESSAGE =
  "Context maintenance scheduled at a settled tool boundary.";

/**
 * Ends the attempt after the request boundary committed a compaction. The loop
 * still holds the uncompacted context, so the run continues from the compacted
 * transcript instead of sending this request.
 */
export class RequestBoundaryCompactedSignal extends Error {
  constructor() {
    super(REQUEST_BOUNDARY_COMPACTED_MESSAGE);
    this.name = "RequestBoundaryCompactedSignal";
  }
}

/** The loop records the signal as a local assistant error; it is neither a provider response nor a failure. */
export function isRequestBoundaryCompactedMessage(message: AgentMessage | undefined): boolean {
  return (
    message?.role === "assistant" &&
    message.stopReason === "error" &&
    message.errorMessage === REQUEST_BOUNDARY_COMPACTED_MESSAGE
  );
}
