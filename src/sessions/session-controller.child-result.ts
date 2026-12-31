import type { ReplyOperation } from "./session-controller.contracts.js";

const networkChildResult = Symbol.for("openclaw.sessionController.networkChildResult");
type MarkedOperation = ReplyOperation & { [networkChildResult]?: true };

export function markNetworkChildResult(operation: MarkedOperation): void {
  operation[networkChildResult] = true;
}

export function hasNetworkChildResult(operation: MarkedOperation | undefined): boolean {
  return operation?.[networkChildResult] === true;
}
