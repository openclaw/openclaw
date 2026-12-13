import type { ReplyOperation } from "./session-controller.contracts.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "./session-controller.identity.js";

export function bindSessionControllerSourceTurnId(
  operation: ReplyOperation,
  sourceTurnId: string,
): void {
  if (
    !isCurrentSessionControllerOperation(operation) ||
    operation.result ||
    operation.abortSignal.aborted
  ) {
    return;
  }
  getSessionControllerEntryForOperation(operation).sourceTurnId = sourceTurnId;
}
