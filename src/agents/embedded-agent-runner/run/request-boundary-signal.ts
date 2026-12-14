import type { AgentMessage } from "../../runtime/index.js";

const REQUEST_BOUNDARY_COMPACTED_MESSAGE =
  "Context maintenance scheduled at a settled tool boundary.";

export class RequestBoundaryCompactedSignal extends Error {
  constructor() {
    super(REQUEST_BOUNDARY_COMPACTED_MESSAGE);
    this.name = "RequestBoundaryCompactedSignal";
  }
}

export function isRequestBoundaryCompactedMessage(message: AgentMessage | undefined): boolean {
  return (
    message?.role === "assistant" &&
    message.stopReason === "error" &&
    message.errorMessage === REQUEST_BOUNDARY_COMPACTED_MESSAGE
  );
}
